import Foundation
import CryptoKit

private let usdcContract = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
private let wrappedEther = "0x4200000000000000000000000000000000000006"
private let gasPriceOracle = "0x420000000000000000000000000000000000000F"

struct TransferQuote {
    let asset, from, recipient, amount, token, chain, nonce, gas, price, maxFee, l1Estimate, data: String
    let destination, allowance: String
    fileprivate let id: UUID
}

protocol PlayerRPC {
    func request(_ method: String, _ params: [Any]) async throws -> String
}
struct BaseRPC: PlayerRPC {
    let url: URL
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        config.httpShouldSetCookies = false
        config.urlCache = nil
        return URLSession(configuration: config)
    }()
    func request(_ method: String, _ params: [Any]) async throws -> String {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["jsonrpc":"2.0","id":1,"method":method,"params":params])
        do {
            let (data,response) = try await Self.session.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 4096 else { throw WalletError("Base RPC unavailable.") }
            guard let body = try JSONSerialization.jsonObject(with: data) as? [String:Any],
                  body["jsonrpc"] as? String == "2.0", (body["id"] as? Int) == 1,
                  let result = body["result"] as? String, result.hasPrefix("0x"), result.count <= 256 else { throw WalletError("Base rejected the request.") }
            return result
        } catch { throw WalletError("Base RPC could not complete the request.") }
    }
}

@MainActor final class WalletCore {
    private let engine: WalletEngine
    private let store: PlayerKeyStore
    private let rpc: PlayerRPC
    private let preview: TrustedPreview
    private var pending: (id: UUID, intent: [String:String], fees: [String:String], until: Date)?
    private var sending = false
    convenience init() throws {
        try verifyAppResources()
        guard let source = Bundle.main.url(forResource:"wallet", withExtension:"js") else { throw WalletError("Missing signed wallet library.") }
        let helper=Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/zevm-preview")
        try self.init(source:source,store:PlayerKeychain(),rpc:BaseRPC(url:URL(string:"https://mainnet.base.org")!),preview:TrustedPreview(executable:helper,environment:[:]))
    }
    init(source: URL, store: PlayerKeyStore, rpc: PlayerRPC, preview: TrustedPreview) throws {
        self.engine = try WalletEngine(source: source)
        self.store = store
        self.rpc = rpc
        self.preview = preview
    }
    func address() throws -> String? { try store.address() }
    private func derive(_ key: Data) throws -> String { try engine.call("address",["key":key.hex],as:String.self) }
    func create() throws -> String {
        guard try address() == nil else { throw WalletError("A wallet already exists.") }
        var key = try randomBytes(32)
        defer { key.resetBytes(in: 0..<key.count) }
        let account = try derive(key)
        try store.insert(key,address: account)
        return account
    }
    func importPlayerKey(_ text: String) throws -> String {
        guard try address()==nil else {throw WalletError("A wallet already exists.")}
        let hex=text.hasPrefix("0x") ? String(text.dropFirst(2)) : text
        guard hex.range(of:"^[0-9a-fA-F]{64}$",options:.regularExpression) != nil else{throw WalletError("Enter a 32-byte private key.")}
        var key=Data();key.reserveCapacity(32)
        defer{key.resetBytes(in:0..<key.count)}
        var i=hex.startIndex
        while i<hex.endIndex {let end=hex.index(i,offsetBy:2);key.append(UInt8(hex[i..<end],radix:16)!);i=end}
        let account=try derive(key)
        try store.insert(key,address:account)
        return account
    }
    func exportBackup(password: String) throws -> Data {
        guard var key = try store.get() else { throw WalletError("Create or restore a wallet first.") }
        defer { key.resetBytes(in: 0..<key.count) }
        return try Backup.seal(key,address: derive(key),password: password)
    }
    func recover(backup: Data, password: String) throws -> String {
        guard try address() == nil else { throw WalletError("A wallet already exists.") }
        var (key,expected) = try Backup.open(backup,password:password)
        defer { key.resetBytes(in: 0..<key.count) }
        let account = try derive(key)
        guard account.lowercased() == expected.lowercased() else { throw WalletError("Backup wallet identity mismatch.") }
        try store.insert(key,address:account)
        return account
    }
    private func checkBase() async throws {
        guard try await rpc.request("eth_chainId",[]) == "0x2105" else { throw WalletError("RPC is not on Base mainnet (8453).") }
    }
    private func funds(_ account: String) async throws -> (String,String) {
        let data = try engine.call("balanceData",["from":account],as:String.self)
        let eth = try await rpc.request("eth_getBalance",[account,"pending"])
        let token = try await rpc.request("eth_call",[["to":usdcContract,"data":data],"pending"])
        return (eth,token)
    }
    func balances() async throws -> String {
        guard let account = try address() else { throw WalletError("Create or restore a wallet first.") }
        try await checkBase()
        let (eth,token) = try await funds(account)
        return try engine.call("balances",["eth":eth,"token":token],as:String.self)
    }
    func prepare(asset:String,recipient:String,amount:String,contract:String = "") async throws -> TransferQuote {
        guard !sending, let account = try address() else { throw WalletError("Wallet unavailable.") }
        pending = nil
        let intent = try engine.call("intent",["asset":asset,"recipient":recipient,"amount":amount,"from":account,"contract":contract],as:[String:String].self)
        let envelope = ["from":account,"to":intent["to"]!,"data":intent["data"]!,"value":intent["value"]!]
        try await checkBase()
        let block=try await rpc.request("eth_blockNumber",[])
        var allowance=""
        if asset=="Revoke" {
            let read=try engine.call("allowanceData",["from":account,"spender":intent["recipient"]!],as:String.self)
            allowance=try await rpc.request("eth_call",[["to":intent["to"]!,"data":read],block])
            guard allowance.range(of:"^0x[0-9a-fA-F]{64}$",options:.regularExpression) != nil else {throw WalletError("The token did not return a valid ERC-20 allowance.")}
        }
        let remote=try await rpc.request("eth_call",[envelope,block])
        let local=try await preview.simulate(envelope,at:block)
        let successWord="0x"+String(repeating:"0",count:63)+"1"
        guard local.lowercased()==remote.lowercased(),asset != "USDC" || local==successWord,
              asset != "Revoke" || local=="0x" || local==successWord,
              !["Wrap","Unwrap"].contains(asset) || local=="0x" else {
            throw WalletError("The local ZEVM transfer simulation differs from Base.")
        }
        let nonce = try await rpc.request("eth_getTransactionCount",[account,"pending"])
        let estimate = try await rpc.request("eth_estimateGas",[envelope])
        let price = try await rpc.request("eth_gasPrice",[])
        let tip = try await rpc.request("eth_maxPriorityFeePerGas",[])
        let l1Data = try engine.call("l1Data",[:],as:String.self)
        let l1 = try await rpc.request("eth_call",[["to":gasPriceOracle,"data":l1Data],"pending"])
        let (eth,token) = try await funds(account)
        let fees = try engine.call("quote",["intent":intent,"nonce":nonce,"estimate":estimate,"price":price,"tip":tip,"l1":l1,"eth":eth,"token":token],as:[String:String].self)
        let id = UUID()
        pending = (id,intent,fees, Date().addingTimeInterval(90))
        return TransferQuote(asset:asset,from:account,recipient:intent["recipient"]!,amount:intent["amount"]!,
            token:asset=="USDC" ? usdcContract : asset=="ETH" ? "Native ETH" : asset=="Revoke" ? intent["to"]! : wrappedEther,chain:"Base mainnet · 8453",nonce:fees["nonceText"]!,gas:fees["gasText"]!,
            price:fees["priceText"]!,maxFee:fees["maxFee"]!,l1Estimate:fees["l1Estimate"]!,data:intent["data"]!,destination:intent["to"]!,allowance:allowance,id:id)
    }
    func send(_ quote:TransferQuote) async throws -> String {
        guard !sending, let entry = pending, entry.id == quote.id, entry.until > Date() else { throw WalletError("Review a fresh transfer.") }
        pending = nil
        sending = true
        defer { sending = false }
        try await checkBase()
        let account = entry.intent["from"]!
        let nonce = try await rpc.request("eth_getTransactionCount",[account,"pending"])
        guard nonce.lowercased() == entry.fees["nonce"], entry.until > Date() else { throw WalletError("The transfer changed or expired. Review it again.") }
        let signed: [String:String] = try {
            guard var key = try store.get() else { throw WalletError("Wallet unavailable.") }
            defer {key.resetBytes(in: 0..<key.count)}
            return try engine.call("sign",["intent":entry.intent,"quote":entry.fees,"key":key.hex],as:[String:String].self)
        }()
        let expected = signed["hash"]!
        do {
            let returned = try await rpc.request("eth_sendRawTransaction",[signed["raw"]!])
            guard returned.lowercased() == expected.lowercased() else { throw WalletError("Transaction hash mismatch.") }
        } catch {
            throw WalletError("Broadcast status unknown. Check this hash on Base before retrying: "+expected)
        }
        return expected
    }
}
