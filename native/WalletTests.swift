import Foundation
import Security

private final class MemoryKeys: PlayerKeyStore {
    var bytes: Data?
    var name: String?
    func address() throws->String? {name}
    func get() throws->Data? {bytes}
    func insert(_ key:Data,address:String) throws {guard bytes==nil else{throw WalletError("duplicate")};bytes=key;name=address}
}
private func check(_ value:Bool,_ message:String) throws {if !value {throw WalletError(message)}}
private func reject(_ f:() throws->Void) throws {do{try f()}catch{return};throw WalletError("Expected refusal.")}
private func rejectAsync(_ f:() async throws->Void) async throws {do{try await f()}catch{return};throw WalletError("Expected refusal.")}
@main struct NativeTests {
    @MainActor static func main() async throws {
        let args=CommandLine.arguments
        let source=URL(fileURLWithPath:args[1]),helper=URL(fileURLWithPath:args[2]),rpcURL=URL(string:args[3])!
        guard rpcURL.host=="127.0.0.1" else{throw WalletError("Test RPC must be loopback.")}
        let preview=TrustedPreview(executable:helper,environment:["TEVM_TEST_RPC":rpcURL.absoluteString,"DYLD_LIBRARY_PATH":helper.deletingLastPathComponent().path])
        let rpc=BaseRPC(url:rpcURL)
        // Isolate real Security.framework item operations in a disposable keychain file.
        let folder=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        defer{try? FileManager.default.removeItem(at:folder)}
        let path=folder.appendingPathComponent("player.keychain-db").path
        var temporary:SecKeychain?
        var temporaryPassword=try randomBytes(32)
        let status=temporaryPassword.withUnsafeBytes{SecKeychainCreate(path,UInt32($0.count),$0.baseAddress,false,nil,&temporary)}
        temporaryPassword.resetBytes(in:0..<temporaryPassword.count)
        guard status==errSecSuccess,let temporary else{throw WalletError("Could not create disposable keychain.")}
        defer{SecKeychainDelete(temporary)}
        let osWallet=try WalletCore(source:source,store:PlayerKeychain(keychain:temporary),rpc:rpc,preview:preview)
        let osAddress=try osWallet.create()
        try check(try osWallet.address()==osAddress,"public Keychain identity")
        _=try osWallet.exportBackup(password:"OS fixture backup password")
        try reject{_=try osWallet.create()}
        let first=MemoryKeys(),restored=MemoryKeys()
        func wallet(_ keys:MemoryKeys)throws->WalletCore {try WalletCore(source:source,store:keys,rpc:rpc,preview:preview)}
        let one=try wallet(first),two=try wallet(restored)
        let address=try one.create(),password="single-use fixture password"
        try check(try one.address()==address,"public address")
        let backup=try one.exportBackup(password:password)
        try reject{_=try two.recover(backup:backup,password:"wrong password")}
        var json=try JSONSerialization.jsonObject(with:backup) as! [String:Any]
        json["address"]="0x"+String(repeating:"00",count:20)
        try reject{_=try two.recover(backup:JSONSerialization.data(withJSONObject:json),password:password)}
        try check(try two.recover(backup:backup,password:password)==address,"restored identity")
        try reject{_=try two.create()}
        try reject{_=try one.recover(backup:backup,password:password)}
        let fixed=MemoryKeys(),sender="0x252dae0a4b9d9b80f504f6418acd2d364c0c59cd",recipient="0x0000000000000000000000000000000000001234"
        let active=try wallet(fixed)
        try reject{_=try active.importPlayerKey(String(repeating:"0",count:64))}
        try check(try active.importPlayerKey(String(repeating:"00",count:31)+"11")==sender,"native import")
        try await rejectAsync{_=try await active.prepare(asset:"BTC",recipient:recipient,amount:"1")}
        try await rejectAsync{_=try await active.prepare(asset:"USDC",recipient:recipient,amount:"0.0000001")}
        for (asset,amount) in [("ETH","0.000001"),("USDC","1.25")] {
            let q=try await active.prepare(asset:asset,recipient:recipient,amount:amount)
            try check(q.from.lowercased()==sender && q.recipient.lowercased()==recipient && q.chain.contains("8453"),"review identity")
            try check(!q.price.isEmpty && !q.l1Estimate.isEmpty && !q.gas.isEmpty && q.maxFee.contains("ETH"),"review network fees")
            let firstHash=try await active.send(q)
            try check(firstHash.count==66,"submitted transfer")
            try await rejectAsync{_=try await active.send(q)}
        }
        let weth="0x4200000000000000000000000000000000000006",token="0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
        for (asset,amount) in [("Wrap","0.000002"),("Unwrap","0.000001"),("Revoke","0")] {
            let q=try await active.prepare(asset:asset,recipient:asset=="Revoke" ? recipient : "",amount:amount,contract:asset=="Revoke" ? token : "")
            try check(q.destination.lowercased()==(asset=="Revoke" ? token : weth).lowercased(),"review contract")
            if asset=="Revoke" {try check(q.allowance.hasSuffix("01f4") && q.data.hasSuffix(String(repeating:"0",count:64)),"exact allowance review")}
            else {try check(q.recipient.lowercased()==sender,"wrap recipient")}
            _=try await active.send(q)
        }
        let engine=try WalletEngine(source:source),key=String(repeating:"00",count:31)+"11"
        let term=["nonce":"0x0","gas":"0x10000","price":"0x2","tip":"0x1"]
        var wrap=try engine.call("intent",["from":sender,"asset":"Wrap","recipient":"","amount":"0.5"],as:[String:String].self)
        wrap["to"]=recipient
        try reject{_=try engine.call("sign",["key":"0x"+key,"quote":term,"intent":wrap],as:[String:String].self)}
        var revoke=try engine.call("intent",["from":sender,"asset":"Revoke","recipient":recipient,"amount":"0","contract":token],as:[String:String].self)
        let wrong=String(revoke["data"]!.dropLast())+"1"
        revoke["data"]=wrong
        try reject{_=try engine.call("sign",["key":"0x"+key,"quote":term,"intent":revoke],as:[String:String].self)}
        try await rejectAsync{_=try await active.prepare(asset:"Revoke",recipient:recipient,amount:"1",contract:token)}
        try await rejectAsync{_=try await active.prepare(asset:"Revoke",recipient:recipient,amount:"0",contract:sender)}
        try await rejectAsync{_=try await active.prepare(asset:"Wrap",recipient:recipient,amount:"1")}
        let block=try await rpc.request("eth_blockNumber",[])
        try await rejectAsync{_=try await preview.simulate(["from":sender,"to":recipient,"value":"0x1","data":"0xd0e30db0"],at:block)}
        try await rejectAsync{_=try await preview.simulate(["from":sender,"to":token,"value":"0x0","data":wrong],at:block)}
        let balance=try await active.balances()
        try check(balance.contains("8.75 USDC"),"real token balance after receipt")
        print("PASS native Voltaire, backup/recovery, ZEVM fork and five confirmed local ETH/USDC/WETH/allowance transactions with tamper refusal.")
    }
}
