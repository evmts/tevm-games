import Foundation
import JavaScriptCore
import Security
import CryptoKit
import CommonCrypto

struct WalletError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

func randomBytes(_ count: Int) throws -> Data {
    var bytes = Data(count: count)
    let status = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }
    guard status == errSecSuccess else { throw WalletError("Secure random generation failed.") }
    return bytes
}

extension Data {
    var hex: String { "0x" + map { String(format: "%02x", $0) }.joined() }
}

struct Backup: Codable {
    let format: String
    let address: String
    let rounds: Int
    let salt: Data
    let ciphertext: Data

    private static let iterations = 600000
    private static let version = "sh.tevm.arcade.wallet.v1"
    private static func derive(_ password: String, salt: Data) throws -> SymmetricKey {
        var pass = Array(password.utf8)
        defer { _ = pass.withUnsafeMutableBytes { $0.initializeMemory(as: UInt8.self, repeating: 0) } }
        guard pass.count >= 12, pass.count <= 1024, salt.count == 16 else {
            throw WalletError("Use a backup password of at least 12 characters and at most 1,024 bytes.")
        }
        var output = [UInt8](repeating: 0, count: 32)
        defer { _ = output.withUnsafeMutableBytes { $0.initializeMemory(as: UInt8.self, repeating: 0) } }
        let status = pass.withUnsafeBytes { raw in salt.withUnsafeBytes { saltBytes in
            CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), raw.bindMemory(to: Int8.self).baseAddress!, pass.count,
                saltBytes.bindMemory(to: UInt8.self).baseAddress!, salt.count, CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                UInt32(iterations), &output, 32)
        } }
        guard status == kCCSuccess else { throw WalletError("Backup key derivation failed.") }
        return SymmetricKey(data: output)
    }
    static func seal(_ key: Data, address: String, password: String) throws -> Data {
        let salt = try randomBytes(16)
        let encrypted = try AES.GCM.seal(key, using: derive(password, salt: salt),
            authenticating: Data((version + ":" + address.lowercased()).utf8))
        guard let combined = encrypted.combined else { throw WalletError("Could not create backup.") }
        return try JSONEncoder().encode(Backup(format: version, address: address, rounds: iterations, salt: salt, ciphertext: combined))
    }
    static func open(_ bytes: Data, password: String) throws -> (Data, String) {
        do {
            guard bytes.count <= 8192 else { throw WalletError("Invalid backup.") }
            let file = try JSONDecoder().decode(Backup.self, from: bytes)
            guard file.format == version, file.rounds == iterations, file.address.count == 42, file.ciphertext.count == 60 else { throw WalletError("Invalid backup.") }
            let key = try AES.GCM.open(AES.GCM.SealedBox(combined: file.ciphertext),
                using: derive(password, salt: file.salt), authenticating: Data((version + ":" + file.address.lowercased()).utf8))
            guard key.count == 32 else { throw WalletError("Invalid backup.") }
            return (key, file.address)
        } catch { throw WalletError("The password or encrypted backup is incorrect.") }
    }
}

protocol PlayerKeyStore {
    func get() throws -> Data?
    func address() throws -> String?
    func insert(_ key: Data, address: String) throws
}
struct PlayerKeychain: PlayerKeyStore {
    private let query: [String: Any]
    private let keychain: SecKeychain?
    init(keychain: SecKeychain? = nil) {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "sh.tevm.arcade.player.v1", kSecAttrAccount as String: "base-player",
        kSecAttrSynchronizable as String: false]
        self.keychain=keychain
        query=q
    }
    func get() throws -> Data? {
        var q = query
        if let keychain {q[kSecMatchSearchList as String]=[keychain]}
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        q[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let key = result as? Data, key.count == 32 else { throw WalletError("Player Keychain is locked or unavailable.") }
        return key
    }
    func address() throws -> String? {
        var q = query
        if let keychain {q[kSecMatchSearchList as String]=[keychain]}
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        q[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let attrs = result as? [String: Any], let bytes = attrs[kSecAttrGeneric as String] as? Data,
              let account = String(data: bytes, encoding: .utf8), account.count == 42 else { throw WalletError("Cannot read public wallet identity.") }
        return account
    }
    func insert(_ key: Data, address: String) throws {
        guard key.count == 32 else { throw WalletError("Invalid player key.") }
        var q = query
        if let keychain {q[kSecUseKeychain as String]=keychain}
        q[kSecValueData as String] = key
        q[kSecAttrGeneric as String] = Data(address.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        q[kSecAttrLabel as String] = "Tevm Arcade · Base player"
        let status = SecItemAdd(q as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw WalletError(status == errSecDuplicateItem ? "A player wallet already exists on this Mac." : "Could not save the player key in Keychain.")
        }
    }
}

final class WalletEngine {
    private let context: JSContext
    init(source: URL) throws {
        guard let runtime = JSContext() else { throw WalletError("Could not initialize wallet engine.") }
        context = runtime
        // Bare JavaScriptCore has no browser globals. Only deterministic UTF-8 and a monotonic
        // clock are provided here. No Swift objects, file handles or network callbacks are exposed.
        let utf8: @convention(block) (String) -> [UInt8] = { Array($0.utf8) }
        let text: @convention(block) ([UInt8]) -> String = { String(decoding: $0, as: UTF8.self) }
        context.setObject(utf8, forKeyedSubscript: "nativeUTF8" as NSString)
        context.setObject(text, forKeyedSubscript: "nativeText" as NSString)
        context.evaluateScript("""
        globalThis.self=globalThis;
        globalThis.TextEncoder=class {encode(s=""){return Uint8Array.from(nativeUTF8(String(s)))}};
        globalThis.TextDecoder=class {decode(a=[]){return nativeText(Array.from(a))}};
        globalThis.performance={now:()=>Date.now()};
        """)
        let sourceText = try String(contentsOf: source, encoding: .utf8)
        context.evaluateScript(sourceText)
        guard context.exception == nil, context.objectForKeyedSubscript("walletCall")?.isObject == true else { throw WalletError("Signed wallet library could not initialize.") }
    }
    func call<T: Decodable>(_ operation: String, _ arguments: [String: Any], as: T.Type) throws -> T {
        let bytes = try JSONSerialization.data(withJSONObject: arguments)
        guard let payload = String(data: bytes, encoding: .utf8),
              let raw = context.objectForKeyedSubscript("walletCall")?.call(withArguments: [operation, payload])?.toString(),
              let out = raw.data(using: .utf8) else { throw WalletError("Wallet operation failed.") }
        if context.exception != nil { context.exception = nil; throw WalletError("Wallet operation failed.") }
        do { return try JSONDecoder().decode(WalletReply<T>.self, from: out).result }
        catch { throw WalletError("Check the amount, recipient checksum, wallet balance and network fees.") }
    }
}
private struct WalletReply<T: Decodable>: Decodable { let result: T }

func verifyAppResources() throws {
    var code: SecStaticCode?
    let url = Bundle.main.bundleURL as CFURL
    var requirement: SecRequirement?
    let rule = #"anchor apple generic and identifier "sh.tevm.arcade" and certificate leaf[subject.OU] = "4QU7J75P89""#
    guard SecRequirementCreateWithString(rule as CFString, [], &requirement) == errSecSuccess,
          SecStaticCodeCreateWithPath(url, [], &code) == errSecSuccess, let code,
          SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures), requirement) == errSecSuccess
    else { throw WalletError("This copy of Tevm Arcade failed its signed resource check.") }
}
