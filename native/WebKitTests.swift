import AppKit
import WebKit

@main struct WebKitTests {
    @MainActor static func main() {
        let app=NSApplication.shared
        app.setActivationPolicy(.accessory)
        let root=URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
        let window=NSWindow(contentRect:NSRect(x:0,y:0,width:900,height:680),styleMask:[.titled,.closable],backing:.buffered,defer:false)
        var launches=0
        var quickActions=[String]()
        let arcade=ArcadeView(assets:root,dataStore:.nonPersistent(),navigateWallet:{quickActions.append($0)},utility:{ action in
            switch action {
            case .wrap(let amount): quickActions.append("wrap "+amount)
            case .unwrap(let amount): quickActions.append("unwrap "+amount)
            case .revoke(_,let who):quickActions.append("revoke "+who)
            }
        },external:{url in quickActions.append(url.absoluteString)},transfer:{_,_,_ in launches += 1})
        window.contentView=arcade.web;window.center();NSApp.activate();window.makeKeyAndOrderFront(nil)
        Task{@MainActor in
            do{
                // Prevent remote assets and APIs from helping this test pass.
                let rules = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}}]"#
                let blocker=try await WKContentRuleListStore.default().compileContentRuleList(forIdentifier:"TevmArcadeNativeOfflineTest",encodedContentRuleList:rules)
                if let blocker{arcade.web.configuration.userContentController.add(blocker)}
                // Keep WebGL's displayed framebuffer readable after compositing during pixel assertions.
                arcade.web.configuration.userContentController.addUserScript(WKUserScript(source:"""
                // A CI window may be occluded. Drive pending platform frame callbacks explicitly.
                const schedule=window.requestAnimationFrame.bind(window), cancel=window.cancelAnimationFrame.bind(window);
                const queued=new Map(); window.requestAnimationFrame=callback=>{
                  const id=schedule(now=>{if (queued.delete(id)) callback(now)});queued.set(id,callback);return id;
                };window.cancelAnimationFrame=id=>{queued.delete(id);cancel(id)};
                window.advanceArcadeTestFrame=()=>{for(const [id,fn] of Array.from(queued)){queued.delete(id);cancel(id);fn(performance.now());}};
                const platformContext=HTMLCanvasElement.prototype.getContext;
                HTMLCanvasElement.prototype.getContext=function(kind, options, ...rest) {
                    if (kind==='webgl2'||kind==='webgl'||kind==='experimental-webgl') options={...options,preserveDrawingBuffer:true};
                    return platformContext.call(this,kind,options,...rest);
                };
                """,injectionTime:.atDocumentStart,forMainFrameOnly:true))
                arcade.show(path:"#/games")
                func evaluate(_ script:String) async throws->Bool {try await arcade.web.evaluateJavaScript(script) as? Bool ?? false}
                func wait(_ script:String) async throws {
                    let end=Date().addingTimeInterval(20)
                    while Date()<end {
                        if (try? await evaluate(script))==true{return}
                        try await Task.sleep(nanoseconds:100_000_000)
                    }
                    let body=try? await arcade.web.callAsyncJavaScript("""
                    const a=performance.getEntriesByType('resource').map(r=>r.name).filter(n=>n.includes('wasm')).slice(0,2);
                    let probe='';for (const url of a) {try {const r=await fetch(url);probe+=r.status+':'+(await r.arrayBuffer()).byteLength;} catch(e){probe+=String(e);}}
                    return document.body.innerText.slice(0,240)+' | '+a.join(',')+' | '+probe+' secure='+isSecureContext+' subtle='+typeof crypto.subtle+' stages='+document.querySelectorAll('[data-stage]').length+' canvases='+Array.from(document.querySelectorAll('[data-stage]')).map(n=>!!n.shadowRoot?.querySelector('canvas'))
                    """,arguments:[:],in:nil,contentWorld:.page)
                    throw NSError(domain:"Native arcade check: "+String(describing:body),code:1)
                }
                try await wait("Object.isFrozen(window.tevmArcadeNative) && !window.walletCall && !window.ethereum && !window.webkit?.messageHandlers?.wallet && !window.webkit?.messageHandlers?.sign")
                try await wait("Array.from(document.querySelectorAll('button, a')).some(e=>e.textContent.trim()==='Practice' || /Play locally|Local practice/i.test(e.textContent))")
                _ = try await evaluate("Array.from(document.querySelectorAll('button, a')).find(e=>e.textContent.trim()==='Practice' || /Play locally|Local practice/i.test(e.textContent)).click(); true")
                try await wait("!!document.querySelector('[data-move]')")
                let stageReady="Array.from(document.querySelectorAll('[data-stage]')).some(n=>!!n.shadowRoot?.querySelector('canvas'))"
                try await wait(stageReady)
                @MainActor func stageImage() async throws -> String {
                    let value=try await arcade.web.callAsyncJavaScript("""
                    window.advanceArcadeTestFrame();
                    const canvas=Array.from(document.querySelectorAll('[data-stage]')).map(n=>n.shadowRoot?.querySelector('canvas')).find(Boolean);
                    if (!canvas || canvas.width < 20 || canvas.height < 20) throw new Error('Empty raylib stage');
                    const gl=canvas.getContext('webgl2')||canvas.getContext('webgl');
                    if (!gl || !gl.getContextAttributes().preserveDrawingBuffer) throw new Error('Unreadable WebGL framebuffer');
                    return canvas.toDataURL('image/png');
                    """,arguments:[:],in:nil,contentWorld:.page)
                    guard let image=value as? String,image.count>400 else{throw NSError(domain:"Missing rendered raylib image",code:6)}
                    return image
                }
                try await Task.sleep(nanoseconds:250_000_000)
                let before=try await stageImage()
                _ = try await evaluate("document.querySelector('[data-move]').click(); true")
                try await wait("/Seat 1 to move/i.test(document.body.innerText) || /1 move/i.test(document.body.innerText)")
                try await Task.sleep(nanoseconds:250_000_000)
                guard try await stageImage() != before else {throw NSError(domain:"Zig move did not change rendered raylib pixels",code:7)}
                _ = try await evaluate("let a=document.createElement('a');a.href='tevm-arcade://transfer?asset=ETH&recipient=0x0000000000000000000000000000000000000001&amount=1'; document.body.append(a);a.click();true")
                try await Task.sleep(nanoseconds:250_000_000)
                guard launches==0 else{throw NSError(domain:"Page opened a native signing form unaided",code:2)}
                _ = try await evaluate("""
                  let approved=document.createElement('a');approved.id='native-gesture-probe';approved.href='tevm-arcade://send';
                  approved.textContent='Native wallet test';approved.style='position:fixed;left:5px;top:5px;width:170px;height:60px;z-index:100000;background:white;';
                  document.body.append(approved);approved.focus();true
                  """)
                // Route a Return key through the real AppKit event loop for each allowed catalog intent.
                NSApp.activate();window.makeKeyAndOrderFront(nil);window.makeFirstResponder(arcade.web)
                try await Task.sleep(nanoseconds:300_000_000)
                let token="0x0000000000000000000000000000000000000002",spender="0x0000000000000000000000000000000000000003"
                let swap="https://app.uniswap.org/swap?chain=base&inputCurrency=ETH&outputCurrency="+token
                let aave="https://app.aave.com/reserve-overview/?underlyingAsset="+token+"&marketName=proto_base_v3"
                let bridges=["https://superbridge.app/base","https://www.base.org/names","https://www.base.org/name/test","https://www.coinbase.com/buy"]
                let liquidity="https://app.uniswap.org/positions/create/v3?chain=base&currencyA=ETH&currencyB="+token
                let external=[swap,aave,liquidity]+bridges
                let walletRoutes=["wallet","create","import","restore","backup","copy","balances","receive","send"].map{("tevm-arcade://"+$0,$0)}
                let native=walletRoutes+[("tevm-arcade://wrap?amount=0.1","wrap 0.1"),("tevm-arcade://unwrap?amount=0.1","unwrap 0.1"),("tevm-arcade://revoke?token="+token+"&spender="+spender,"revoke "+spender)]
                for (url,expected) in native+external.map({($0,$0)}) {
                    _=try await arcade.web.callAsyncJavaScript("""
                       const link=document.getElementById('native-gesture-probe');link.href=url;
                       link.target=url.startsWith("https:")?"_blank":"_self";link.rel="noopener noreferrer";link.focus();
                       if(url.startsWith("https:")) {
                           // Attempt a second, programmatic allowlisted navigation during the real key event.
                           link.onclick=()=>{const other=document.createElement("a");other.href="https://www.base.org/name/injected";other.click()};
                       }
                       return true;
                       """,arguments:["url":url],in:nil,contentWorld:.page)
                    for kind in [NSEvent.EventType.keyDown,.keyUp] {
                        let key=NSEvent.keyEvent(with:kind,location:.zero,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:window.windowNumber,context:nil,characters:"\r",charactersIgnoringModifiers:"\r",isARepeat:false,keyCode:36)!
                        NSApp.postEvent(key,atStart:false)
                        try await Task.sleep(nanoseconds:100_000_000)
                    }
                    let until=Date().addingTimeInterval(3)
                    while quickActions.isEmpty && Date()<until {try await Task.sleep(nanoseconds:50_000_000)}
                    guard quickActions==[expected] else {throw NSError(domain:"User-activated wallet handoff missing",code:4)}
                    quickActions.removeAll()
                }
                guard arcade.web.url?.scheme=="tevm-game",arcade.web.url?.host=="local" else{throw NSError(domain:"Remote content entered native wallet webview",code:9)}
                for bad in ["https://app.uniswap.org.attacker.invalid/swap","https://www.base.org/names?redirect=https://example.com","https://www.coinbase.com:99/buy","http://superbridge.app/base","https://www.base.org/name/%2Foutside","https://example.com@www.base.org/names",swap+"&callback=https://example.com"] {
                    guard !ArcadeView.officialLink(URL(string:bad)!) else{throw NSError(domain:"Invalid official link accepted",code:10)}
                }
                for bad in ["wrap?amount=1&to="+spender,"unwrap?amount=-1","revoke?token="+token+"&spender="+spender+"&amount=1","revoke?token="+token+"&token="+token] {
                    guard NativeUtility(URL(string:"tevm-arcade://"+bad)!)==nil else{throw NSError(domain:"Forbidden utility fields accepted",code:8)}
                }
                guard ArcadeView.transferIntent(URL(string:"tevm-arcade://transfer?asset=BTC&recipient=0x0000000000000000000000000000000000000001&amount=1")!)==nil else{throw NSError(domain:"Unknown asset accepted",code:3)}
                _=try await evaluate("location.hash='#/';true")
                try await wait("!!document.querySelector('a[href=\"tevm-arcade://wallet\"]') && !!document.querySelector('#hm-search') && !document.querySelector('a[href=\"#/welcome\"]')")
                print("PASS offline local WebKit game, changed raylib pixels, isolated signing and backup, blocked scripted handoff, native keyboard wallet handoff, native home, and official external browser destinations.")
                exit(0)
            }catch{FileHandle.standardError.write(Data((String(describing:error)+" "+((error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? "")+"\n").utf8));exit(1)}
        }
        app.run()
    }
}
