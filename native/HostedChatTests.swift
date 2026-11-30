import CryptoKit
import Foundation
import WebKit

/// The real WK page owns its conversation credentials. An independent HTTP MCP test client
/// owns its PKCE verifier and grant. A six-digit consent prompt joins the two identities.
@MainActor func testHostedChat(in web:WKWebView,origin:URL) async throws {
    let local=origin.host=="127.0.0.1" && origin.scheme=="http"
    guard local || origin.absoluteString=="https://games.tevm.sh" else{throw WalletError("Expected the public arcade origin or explicit loopback workerd.")}
    let driver=URLSession(configuration:.ephemeral)
    defer{driver.invalidateAndCancel()}
    func post(_ url:URL,_ body:[String:Any],token:String?=nil,expected:Int=200) async throws -> [String:Any] {
        var request=URLRequest(url:url,timeoutInterval:15)
        request.httpMethod="POST"
        request.setValue("application/json",forHTTPHeaderField:"Content-Type")
        if let token {request.setValue("Bearer "+token,forHTTPHeaderField:"Authorization")}
        request.httpBody=try JSONSerialization.data(withJSONObject:body)
        let (data,response)=try await driver.data(for:request)
        guard let http=response as? HTTPURLResponse,http.statusCode==expected else{throw WalletError("Agent test endpoint failed at "+url.pathComponents.last!+" ("+String((response as? HTTPURLResponse)?.statusCode ?? 0)+").")}
        return (try? JSONSerialization.jsonObject(with:data) as? [String:Any]) ?? [:]
    }
    @MainActor func js(_ script:String,_ arguments:[String:Any]=[:]) async throws->Any? {
        try await web.callAsyncJavaScript(script,arguments:arguments,in:nil,contentWorld:.page)
    }
    @MainActor func wait(_ label:String,_ predicate:String,seconds:TimeInterval=24) async throws {
        let limit=Date().addingTimeInterval(seconds)
        while Date()<limit {
            if (try? await js("return Boolean("+predicate+")")) as? Bool==true{return}
            try await Task.sleep(for:.milliseconds(150))
        }
        // Keep the attach reference, pairing code, bearer and transcript out of logs.
        throw WalletError("Native agent test timed out at "+label+".")
    }
    @MainActor func click(_ selector:String) async throws{
        guard try await js("const target=document.querySelector(sel);if(!target)return false;target.click();return true",["sel":selector]) as? Bool==true else{throw WalletError("Missing native agent control "+selector)}
    }
    func token(_ bytes:Data)->String {bytes.base64EncodedString().replacingOccurrences(of:"+",with:"-").replacingOccurrences(of:"/",with:"_").replacingOccurrences(of:"=",with:"")}
    if local {
        // Preserve the real browser CORS boundary. A development test selects local workerd.
        _=try await js("""
        const direct=window.fetch.bind(window);
        window.fetch=(input,options)=>{
          const u=new URL(typeof input==='string'?input:input.url,location.href);
          if(u.origin==='https://games.tevm.sh' && u.pathname.startsWith('/api/conversations'))
            return direct(origin+u.pathname+u.search,options);
          return direct(input,options);
        };
        """,["origin":origin.absoluteString])
    }
    _=try await js("window.dispatchEvent(new Event('arcade:commands'))")
    try await wait("palette","document.querySelector('#arcade-commands[open] [data-ac=chat]')")
    try await click("[data-ac=chat]")
    try await wait("pair action","document.querySelector('[data-ac=pair]')")
    try await click("[data-ac=pair]")
    try await wait("attachment reference","document.querySelector('.ac-attach')?.textContent.includes('ar1_')")
    guard let reference=try await js("return document.querySelector('.ac-attach').textContent.match(/ar1_[A-Za-z0-9_-]+/)[0]") as? String else{throw WalletError("Missing attachment reference.")}
    if let host=ProcessInfo.processInfo.environment["ARCADE_TEST_AGENT"],["claude","codex"].contains(host) {
        let directory=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString,isDirectory:true)
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        defer{try? FileManager.default.removeItem(at:directory)}
        let connector=directory.appendingPathComponent("base-arcade-agent.mjs")
        let (bytes,download)=try await driver.data(from:origin.appendingPathComponent("downloads/base-arcade-agent.mjs"))
        let sha=SHA256.hash(data:bytes).map{String(format:"%02x",$0)}.joined()
        guard (download as? HTTPURLResponse)?.statusCode==200,
              try await js("return document.querySelector('.ac-attach').textContent.includes(digest+'  base-arcade-agent.mjs')",["digest":sha]) as? Bool==true else{
            throw WalletError("Downloaded agent connector differs from the WebKit pin.")
        }
        try bytes.write(to:connector)
        let log=directory.appendingPathComponent("connector.log")
        try Data().write(to:log)
        let output=try FileHandle(forWritingTo:log)
        defer{try? output.close()}
        let proc=Process()
        proc.executableURL=URL(fileURLWithPath:"/usr/bin/env")
        proc.arguments=["node",connector.path,"pair",reference,"--agent",host,"--store",directory.appendingPathComponent("grant").path,"--origin",origin.absoluteString]
        proc.standardError=output;proc.standardOutput=FileHandle.nullDevice;proc.standardInput=FileHandle.nullDevice
        try proc.run()
        defer{if proc.isRunning{proc.terminate()}}
        try await wait("terminal code form","document.querySelector('[data-ac-form=approve]')")
        let regex=try NSRegularExpression(pattern:"pairing code in Base Arcade: ([0-9]{6})")
        var terminalCode:String?
        for _ in 0..<50 {
            let contents=(try? String(contentsOf:log,encoding:.utf8)) ?? ""
            if let m=regex.firstMatch(in:contents,range:NSRange(contents.startIndex...,in:contents)),let r=Range(m.range(at:1),in:contents){terminalCode=String(contents[r]);break}
            try await Task.sleep(for:.milliseconds(150))
        }
        guard let terminalCode else{throw WalletError("The agent did not display its one-time code.")}
        _=try await js("const f=document.querySelector('[data-ac-form=approve]');f.elements.code.value=code;f.requestSubmit()",["code":terminalCode])
        try await wait("paired agent","document.querySelector('.ac-agent')")
        try await click("[data-ac=find]")
        let question="Use arcade_run and explorer.lookup to find Base block 45000000. Reply with its full block hash and the explorer action."
        _=try await js("const q=document.querySelector('#arcade-command-search');q.value=question;q.dispatchEvent(new Event('input',{bubbles:true}));q.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))",["question":question])
        let known="0xf7a96e76fc755d3df0c67d278c46fb2683011517cad50576380f515eaa3a4dd6"
        try await wait("live agent block and action","document.querySelector('.ac-turns')?.textContent.includes('"+known+"') && document.querySelector('[data-suggestion]')",seconds:180)
        try await click("[data-suggestion]")
        try await wait("suggested block in explorer","Array.from(document.querySelectorAll('[data-field]')).some(el=>el.value==='45000000')")
        try await click("[data-ac=chat]")
        try await click("[data-ac=revoke]")
        try await wait("revoked native agent","document.querySelector('[data-ac=pair]')")
        print("PASS native WebKit, downloaded and digest-checked "+host+" connector, public Base block, suggested command and revocation.")
        return
    }
    let verifier=token(try randomBytes(32)), challenge=token(Data(SHA256.hash(data:Data(verifier.utf8))))
    let start=try await post(origin.appendingPathComponent("api/attach/start"),["attachRef":reference,"agentName":"Native QA agent","codeChallenge":challenge])
    guard let request=start["requestId"] as? String,let code=start["pairingCode"] as? String else{throw WalletError("Incomplete attach challenge.")}
    try await wait("six-digit consent form","document.querySelector('[data-ac-form=approve]')")
    _=try await js("const f=document.querySelector('[data-ac-form=approve]');f.elements.code.value=code;f.requestSubmit()",["code":code])
    let exchange=origin.appendingPathComponent("api/attach/exchange")
    let body=["attachRef":reference,"requestId":request,"codeVerifier":verifier]
    var grant:[String:Any]=[:]
    for _ in 0..<30 {
        if let result=try? await post(exchange,body) {grant=result;break}
        try await Task.sleep(for:.milliseconds(120))
    }
    guard let capability=grant["agentToken"] as? String,let location=grant["mcpUrl"] as? String,let mcp=URL(string:location),
          mcp.scheme==origin.scheme,mcp.host==origin.host,mcp.port==origin.port else{throw WalletError("Agent grant unavailable.")}
    let initCall:[String:Any]=["jsonrpc":"2.0","id":1,"method":"initialize","params":["protocolVersion":"2025-06-18","capabilities":[:],"clientInfo":["name":"Arcade native regression","version":"0.2.0"]]]
    guard try await post(mcp,initCall,token:capability)["result"] != nil else{throw WalletError("MCP initialization failed.")}
    func call(_ name:String,_ args:[String:Any]) async throws -> [String:Any] {
        let msg:[String:Any]=["jsonrpc":"2.0","id":2,"method":"tools/call","params":["name":name,"arguments":args]]
        guard let r=try await post(mcp,msg,token:capability)["result"] as? [String:Any],r["isError"] as? Bool != true,
              let value=r["structuredContent"] as? [String:Any] else{throw WalletError("MCP tool refused "+name)}
        return value
    }
    try await wait("paired conversation","document.querySelector('.ac-agent')")
    let question="Verify my local game catalog."
    _=try await js("const f=document.querySelector('[data-ac-form=send]');f.elements.message.value=question;f.requestSubmit()",["question":question])
    try await wait("server acknowledged question","Array.from(document.querySelectorAll('.ac-turns article small')).some(status=>status.textContent==='pending')")
    let next=try await call("conversation_next",[:])
    guard let turn=next["turn"] as? [String:Any],turn["text"] as? String==question,let id=turn["id"] as? String,let lease=next["lease"] as? String else{throw WalletError("Wrong leased turn.")}
    let reply="The native verification agent received and answered this exact turn."
    _=try await call("conversation_respond",["turnId":id,"lease":lease,"text":reply,"actions":[]])
    try await wait("MCP reply in WebKit","Array.from(document.querySelectorAll('.ac-turns p')).some(p=>p.textContent==='The native verification agent received and answered this exact turn.')")
    try await click("[data-ac=revoke]")
    try await wait("disconnected agent","document.querySelector('[data-ac=pair]')")
    _=try await post(mcp,initCall,token:capability,expected:401)
    print("PASS native WebKit "+(local ? "loopback" : "production")+" conversation, PKCE consent, separate MCP agent lease and reply, and revoked grant.")
}
