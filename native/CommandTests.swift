import AppKit
import WebKit

private struct EmptyPlayerVault: PlayerKeyStore {
    func address() throws -> String? { nil }
    func get() throws -> Data? { throw WalletError("Web navigation attempted to read a key.") }
    func insert(_ key:Data,address:String) throws { throw WalletError("Web navigation attempted to create a key.") }
}

@main struct CommandTests {
    @MainActor static func main() {
        let app=NSApplication.shared
        app.setActivationPolicy(.accessory)
        let assets=URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
        let script=URL(fileURLWithPath:CommandLine.arguments[2])
        let owner=WalletApp(assets:assets,webDataStore:.nonPersistent(),openWallet:{
            try WalletCore(source:script,store:EmptyPlayerVault(),rpc:BaseRPC(url:URL(string:"http://127.0.0.1:1")!),preview:TrustedPreview(executable:URL(fileURLWithPath:"/usr/bin/false"),environment:[:]))
        })
        app.delegate=owner
        Task{@MainActor in
            do {
                func until(_ label:String,_ check:@MainActor () async throws -> Bool) async throws {
                    let deadline=Date().addingTimeInterval(16)
                    while Date()<deadline {if (try? await check())==true{return};try await Task.sleep(for:.milliseconds(60))}
                    throw WalletError("Missing "+label)
                }
                @MainActor func find<T:NSView>(_ type:T.Type,in view:NSView)->T? {
                    if let match=view as? T{return match}
                    for child in view.subviews {if let match=find(type,in:child){return match}}
                    return nil
                }
                try await until("native window"){app.windows.contains(where:{$0.title=="Tevm Arcade"})}
                guard let window=app.windows.first(where:{$0.title=="Tevm Arcade"}),let root=window.contentView,
                      let tabs=find(NSSegmentedControl.self,in:root) else{throw WalletError("Native tab control missing.")}
                app.activate();window.makeKeyAndOrderFront(nil)
                @MainActor func key(_ chars:String,_ code:UInt16,_ flags:NSEvent.ModifierFlags = []) async throws {
                    for kind in [NSEvent.EventType.keyDown,.keyUp] {
                        let e=NSEvent.keyEvent(with:kind,location:.zero,modifierFlags:flags,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:window.windowNumber,context:nil,characters:chars,charactersIgnoringModifiers:chars,isARepeat:false,keyCode:code)!
                        app.postEvent(e,atStart:false)
                        try await Task.sleep(for:.milliseconds(100))
                    }
                }
                for segment in [0,1,2,0] {
                    if tabs.selectedSegment != segment {
                        tabs.selectedSegment=segment
                        guard tabs.sendAction(tabs.action,to:tabs.target) else{throw WalletError("Native tab action failed.")}
                    }
                    if segment != 0 {
                        try await until("signed local web document"){guard let w=find(WKWebView.self,in:root) else{return false};return !w.isLoading && w.url?.scheme=="tevm-game"}
                    }
                    try await key("k",40,[.command])
                    try await until("command palette from native tab "+String(segment)){
                        guard let w=find(WKWebView.self,in:root) else{return false}
                        return try await w.evaluateJavaScript("!!document.querySelector('#arcade-commands[open]') && document.activeElement?.id==='arcade-command-search'") as? Bool==true
                    }
                    guard let w=find(WKWebView.self,in:root) else{throw WalletError("Command view missing.")}
                    guard try await w.evaluateJavaScript("Object.isFrozen(window.tevmArcadeNative)&&!window.ethereum&&!window.walletCall&&!window.webkit?.messageHandlers?.sign") as? Bool==true else{throw WalletError("Privileged API exposed.")}
                    try await key("\u{1b}",53)
                    try await until("Escape dismissal"){try await w.evaluateJavaScript("!document.querySelector('#arcade-commands[open]')") as? Bool==true}
                }
                // The native backup command in the real catalog may only reach the protected
                // wallet view after a physical key activates its independently reviewed anchor.
                guard let web=find(WKWebView.self,in:root) else{throw WalletError("Missing signed webview.")}
                try await key("k",40,[.command])
                try await until("native command search"){try await web.evaluateJavaScript("!!document.querySelector('#arcade-commands[open] #arcade-command-search')") as? Bool==true}
                _=try await web.evaluateJavaScript("""
                  const search=document.querySelector('#arcade-command-search');search.value='Back up native wallet';search.dispatchEvent(new Event('input',{bubbles:true}));true
                  """)
                try await until("native backup action"){try await web.evaluateJavaScript("!!document.querySelector('[data-pick=\"native.backup\"]')") as? Bool==true}
                _=try await web.evaluateJavaScript("document.querySelector('[data-pick=\"native.backup\"]').click();true")
                try await until("reviewed native backup link"){try await web.evaluateJavaScript("!!document.querySelector('a[href=\"tevm-arcade://backup\"]')") as? Bool==true}
                _=try await web.evaluateJavaScript("document.querySelector('a[href=\"tevm-arcade://backup\"]').focus();true")
                try await key("\r",36)
                try await until("native approval boundary"){tabs.selectedSegment==0}
                try await key("k",40,[.command])
                try await until("fresh search from native action"){try await web.evaluateJavaScript("document.activeElement?.id==='arcade-command-search'") as? Bool==true}
                try await key("\u{1b}",53)
                try await until("closed native action palette"){try await web.evaluateJavaScript("!document.querySelector('#arcade-commands[open]')") as? Bool==true}
                if CommandLine.arguments.count==5 {
                    guard CommandLine.arguments[3]=="--chat",let base=URL(string:CommandLine.arguments[4]),let web=find(WKWebView.self,in:root) else{throw WalletError("Expected --chat and an explicit endpoint.")}
                    try await testHostedChat(in:web,origin:base)
                }
                print("PASS AppKit Command-K from cold wallet, game, utility, warm wallet; focused search, Escape, and native key isolation.")
                exit(0)
            } catch{FileHandle.standardError.write(Data((error.localizedDescription+"\n").utf8));exit(1)}
        }
        withExtendedLifetime(owner){app.run()}
    }
}
