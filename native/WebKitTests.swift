import AppKit
import WebKit

@main struct WebKitTests {
    @MainActor static func main() {
        let app=NSApplication.shared
        app.setActivationPolicy(.accessory)
        let root=URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
        let window=NSWindow(contentRect:NSRect(x:0,y:0,width:900,height:680),styleMask:[.titled,.closable],backing:.buffered,defer:false)
        var launches=0
        let arcade=ArcadeView(assets:root,transfer:{_,_,_ in launches += 1})
        window.contentView=arcade.web;window.orderFront(nil)
        Task{@MainActor in
            do{
                // Prevent remote assets and APIs from helping this test pass.
                let rules = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}}]"#
                let blocker=try await WKContentRuleListStore.default().compileContentRuleList(forIdentifier:"TevmArcadeNativeOfflineTest",encodedContentRuleList:rules)
                if let blocker{arcade.web.configuration.userContentController.add(blocker)}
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
                    return document.body.innerText.slice(0,240)+' | '+a.join(',')+' | '+probe
                    """,arguments:[:],in:nil,contentWorld:.page)
                    throw NSError(domain:"Native arcade check: "+String(describing:body),code:1)
                }
                try await wait("Object.isFrozen(window.tevmArcadeNative) && !window.walletCall && !window.ethereum && !window.webkit?.messageHandlers?.wallet && !window.webkit?.messageHandlers?.sign")
                try await wait("Array.from(document.querySelectorAll('button, a')).some(e=>e.textContent.trim()==='Practice' || /Play locally|Local practice/i.test(e.textContent))")
                _ = try await evaluate("Array.from(document.querySelectorAll('button, a')).find(e=>e.textContent.trim()==='Practice' || /Play locally|Local practice/i.test(e.textContent)).click(); true")
                try await wait("!!document.querySelector('[data-move]')")
                _ = try await evaluate("document.querySelector('[data-move]').click(); true")
                try await wait("!!document.querySelector('[aria-label*=\"seat 0\"], [aria-label*=\"Seat 0\"]') || /1 move/i.test(document.body.innerText)")
                _ = try await evaluate("let a=document.createElement('a');a.href='tevm-arcade://transfer?asset=ETH&recipient=0x0000000000000000000000000000000000000001&amount=1'; document.body.append(a);a.click();true")
                try await Task.sleep(nanoseconds:250_000_000)
                guard launches==0 else{throw NSError(domain:"Page opened a native signing form unaided",code:2)}
                guard ArcadeView.transferIntent(URL(string:"tevm-arcade://transfer?asset=BTC&recipient=0x0000000000000000000000000000000000000001&amount=1")!)==nil else{throw NSError(domain:"Unknown asset accepted",code:3)}
                print("PASS signed local origin, bundled offline practice, player move and absence of web signing/backup capabilities.")
                exit(0)
            }catch{FileHandle.standardError.write(Data((error.localizedDescription+"\n").utf8));exit(1)}
        }
        app.run()
    }
}
