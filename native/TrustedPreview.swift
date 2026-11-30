import Foundation

struct TrustedPreview {
    let executable: URL
    let environment: [String:String]
    func simulate(_ envelope:[String:String],at block:String) async throws -> String {
        try await Task.detached {
            let process=Process(), input=Pipe(), output=Pipe()
            process.executableURL=executable
            process.environment=environment
            process.standardInput=input
            process.standardOutput=output
            process.standardError=FileHandle.nullDevice
            var fields=envelope;fields["block"]=block
            let payload=try JSONSerialization.data(withJSONObject:fields)
            try process.run()
            let deadline=DispatchWorkItem{if process.isRunning { process.terminate() }}
            DispatchQueue.global().asyncAfter(deadline:.now()+20,execute:deadline)
            defer{deadline.cancel()}
            try input.fileHandleForWriting.write(contentsOf:payload);try input.fileHandleForWriting.close()
            let result=try output.fileHandleForReading.readToEnd() ?? Data()
            process.waitUntilExit()
            guard process.terminationStatus==0,result.count<=130,let hex=String(data:result,encoding:.utf8),hex.hasPrefix("0x") else{throw WalletError("Local ZEVM could not verify this transfer on the Base fork.")}
            return hex
        }.value
    }
}
