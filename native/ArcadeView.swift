import AppKit
import WebKit

// Game JavaScript runs in WebKit's content process. There is no script message handler, EIP-1193
// provider or bridge into JavaScriptCore. A clicked same-origin main-frame link can open a form.
enum NativeUtility {
    case wrap(String), unwrap(String), revoke(token:String,spender:String)
    init?(_ url:URL) {
        guard url.scheme=="tevm-arcade",let host=url.host,url.path.isEmpty,url.user==nil,url.password==nil,url.port==nil,url.fragment==nil,
              let items=URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems else{return nil}
        if (host=="wrap" || host=="unwrap"),items.count==1,items[0].name=="amount",let amount=items[0].value,
           amount.count<=96,amount.range(of:"^(?:0|[1-9][0-9]*)(?:\\.[0-9]{1,18})?$",options:.regularExpression) != nil {
            self = host=="wrap" ? .wrap(amount) : .unwrap(amount)
            return
        }
        guard host=="revoke",items.count==2,Set(items.map(\.name))==Set(["token","spender"]),
              let token=items.first(where:{$0.name=="token"})?.value,let spender=items.first(where:{$0.name=="spender"})?.value,
              [token,spender].allSatisfy({$0.range(of:"^0x[0-9a-fA-F]{40}$",options:.regularExpression) != nil}) else{return nil}
        self = .revoke(token:token,spender:spender)
    }
}

@MainActor final class ArcadeView: NSObject, WKNavigationDelegate, WKURLSchemeHandler {
    private let assets: URL
    private var gestureAt = Date.distantPast
    private var monitor: Any?
    private let transfer: (String,String,String)->Void
    private let utility: (NativeUtility)->Void
    private let navigateWallet: (String)->Void
    private(set) var web: WKWebView!
    init(assets: URL, dataStore: WKWebsiteDataStore? = nil, navigateWallet: @escaping(String)->Void = {_ in}, utility: @escaping(NativeUtility)->Void = {_ in}, transfer: @escaping(String,String,String)->Void) {
        self.assets=assets.resolvingSymlinksInPath().standardizedFileURL
        self.transfer=transfer
        self.utility=utility
        self.navigateWallet=navigateWallet
        super.init()
        let config=WKWebViewConfiguration()
        if let dataStore {config.websiteDataStore=dataStore}
        config.setURLSchemeHandler(self,forURLScheme:"tevm-game")
        config.userContentController.addUserScript(WKUserScript(source:"if (location.protocol === 'tevm-game:' && location.host === 'local') Object.defineProperty(window,'tevmArcadeNative',{value:Object.freeze({version:'1'}),writable:false,configurable:false});",injectionTime:.atDocumentStart,forMainFrameOnly:true))
        config.preferences.javaScriptCanOpenWindowsAutomatically=false
        web=WKWebView(frame:.zero,configuration:config)
        web.navigationDelegate=self
        monitor=NSEvent.addLocalMonitorForEvents(matching:[.leftMouseUp,.keyDown]) { [weak self] event in
            guard let self,event.window === self.web.window,self.web.window != nil else{return event}
            let clicked=event.type == .leftMouseUp && self.web.bounds.contains(self.web.convert(event.locationInWindow,from:nil))
            let keyboard=event.type == .keyDown && [36,49,76].contains(Int(event.keyCode)) && (self.web.window?.firstResponder as? NSView)?.isDescendant(of:self.web) == true
            if clicked || keyboard { self.gestureAt=Date() }
            return event
        }
    }
    deinit {if let monitor {NSEvent.removeMonitor(monitor)}}
    func show(path:String) {
        web.load(URLRequest(url:URL(string:"tevm-game://local/"+path)!))
    }
    func webView(_ webView:WKWebView,decidePolicyFor action:WKNavigationAction,decisionHandler:@escaping(WKNavigationActionPolicy)->Void) {
        guard let url=action.request.url else{decisionHandler(.cancel);return}
        if url.scheme=="tevm-game",url.host=="local" {decisionHandler(.allow);return}
        if Date().timeIntervalSince(gestureAt)<1.5, action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
           action.sourceFrame.securityOrigin.protocol=="tevm-game",action.sourceFrame.securityOrigin.host=="local",
           url.scheme=="tevm-arcade" {
            gestureAt = .distantPast
            decisionHandler(.cancel)
            if let values=Self.transferIntent(url) {transfer(values.0,values.1,values.2)}
            else if let action=NativeUtility(url){utility(action)}
            else if let host=url.host,["wallet","receive","send"].contains(host),url.absoluteString=="tevm-arcade://"+host {navigateWallet(host)}
            return
        }
        decisionHandler(.cancel)
    }
    static func transferIntent(_ url: URL)->(String,String,String)? {
        guard url.scheme=="tevm-arcade",url.host=="transfer",url.path.isEmpty,url.user==nil,url.password==nil,url.port==nil,url.fragment==nil,
              let fields=URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems,fields.count==3,Set(fields.map(\.name))==Set(["asset","recipient","amount"])
        else{return nil}
        let input=Dictionary(uniqueKeysWithValues:fields.map{($0.name,$0.value ?? "")})
        guard let asset=input["asset"],asset=="ETH" || asset=="USDC",let r=input["recipient"], r.range(of:"^0x[0-9a-fA-F]{40}$",options:.regularExpression) != nil,
              let a=input["amount"],a.count<=96,a.range(of:"^[0-9]+(?:\\.[0-9]+)?$",options:.regularExpression) != nil else{return nil}
        return (asset,r,a)
    }
    func webView(_ webView:WKWebView,start task:WKURLSchemeTask) {
        guard let url=task.request.url, url.scheme=="tevm-game",url.host=="local",task.request.httpMethod=="GET" else{task.didFailWithError(URLError(.unsupportedURL));return}
        let path=url.path.isEmpty || url.path=="/" ? "index.html" : String(url.path.dropFirst())
        let file=assets.appendingPathComponent(path).resolvingSymlinksInPath().standardizedFileURL
        guard file.path.hasPrefix(assets.path+"/"),!path.split(separator:"/").contains(".."),let bytes=try? Data(contentsOf:file,options:.mappedIfSafe) else{task.didFailWithError(URLError(.fileDoesNotExist));return}
        let mime=["html":"text/html","js":"application/javascript","mjs":"application/javascript","css":"text/css","json":"application/json","wasm":"application/wasm","svg":"image/svg+xml","png":"image/png","woff2":"font/woff2"][file.pathExtension] ?? "application/octet-stream"
        let response=HTTPURLResponse(url:url,statusCode:200,httpVersion:"HTTP/1.1",headerFields:["Content-Type":mime,"Content-Length":String(bytes.count),"Access-Control-Allow-Origin":"*"])!
        task.didReceive(response);task.didReceive(bytes);task.didFinish()
    }
    func webView(_ webView:WKWebView,stop task:WKURLSchemeTask){}
}
