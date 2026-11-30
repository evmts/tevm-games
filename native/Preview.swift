// The helper accepts one pinned, read-only eth_call on stdin and exits. It never opens a socket
// for incoming RPC. No player key or signing API is linked into this executable.
import Foundation
@_silgen_name("zevm_node_create") private func nodeCreate(_ config: UnsafePointer<CChar>) -> OpaquePointer?
@_silgen_name("zevm_node_destroy") private func nodeDestroy(_ node: OpaquePointer)
@_silgen_name("zevm_node_rpc") private func nodeRPC(_ node: OpaquePointer, _ bytes: UnsafePointer<UInt8>, _ size: Int, _ response: UnsafeMutablePointer<UnsafeMutablePointer<UInt8>?>, _ length: UnsafeMutablePointer<Int>) -> Int32
@_silgen_name("zevm_node_free_response") private func releaseResponse(_ data: UnsafeMutablePointer<UInt8>, _ length: Int)
enum PreviewError: Error { case invalid }
private func call(_ node: OpaquePointer, _ method: String, _ params: [Any]) throws -> Any {
    let data=try JSONSerialization.data(withJSONObject:["jsonrpc":"2.0","id":1,"method":method,"params":params])
    var out: UnsafeMutablePointer<UInt8>?
    var length=0
    let status=data.withUnsafeBytes{nodeRPC(node,$0.bindMemory(to:UInt8.self).baseAddress!,data.count,&out,&length)}
    guard let out else {throw PreviewError.invalid}
    defer{releaseResponse(out,length)}
    guard status==0,length>0,length<2_000_000,let reply=try JSONSerialization.jsonObject(with:Data(bytes:out,count:length)) as? [String:Any],let result=reply["result"] else {throw PreviewError.invalid}
    return result
}
private func allowedCall(to:String,value:String,data:String)->Bool {
    let weth="0x4200000000000000000000000000000000000006"
    let usdc="0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
    let wordAddress="[0]{24}[0-9a-f]{40}"
    if data=="0x" {return value != "0x0"}
    if to==weth, data=="0xd0e30db0" {return value != "0x0"}
    guard value=="0x0" else{return false}
    if to==weth, data.range(of:"^0x2e1a7d4d[0-9a-f]{64}$",options:.regularExpression) != nil {return true}
    if to==usdc, data.range(of:"^0xa9059cbb"+wordAddress+"[0-9a-f]{64}$",options:.regularExpression) != nil {return true}
    return data.range(of:"^0x095ea7b3"+wordAddress+"0{64}$",options:.regularExpression) != nil
}
@main struct Preview {
    static func main() {
        do {
            guard let bytes=try FileHandle.standardInput.read(upToCount:4097),bytes.count<=4096,
                  let request=try JSONSerialization.jsonObject(with:bytes) as? [String:String],
                  let block=request["block"],block.range(of:"^0x[0-9a-f]{1,16}$",options:.regularExpression) != nil,
                  let to=request["to"],let from=request["from"],[from,to].allSatisfy({$0.range(of:"^0x[0-9a-fA-F]{40}$",options:.regularExpression) != nil}),
                  let value=request["value"],value.range(of:"^0x[0-9a-f]{1,64}$",options:.regularExpression) != nil,
                  let data=request["data"],allowedCall(to:to.lowercased(),value:value,data:data)
            else {throw PreviewError.invalid}
            #if LOCAL_TEST
            guard let rpc=ProcessInfo.processInfo.environment["TEVM_TEST_RPC"],URL(string:rpc)?.host=="127.0.0.1" else {throw PreviewError.invalid}
            #else
            let rpc="https://mainnet.base.org"
            #endif
            guard let node=nodeCreate("{\"chain_id\":8453}") else {throw PreviewError.invalid}
            defer{nodeDestroy(node)}
            _=try call(node,"zevm_reset",[["forking":["jsonRpcUrl":rpc,"blockNumber":block]]])
            guard try call(node,"eth_chainId",[]) as? String=="0x2105", let result=try call(node,"eth_call",[["from":from,"to":to,"value":value,"data":data],"latest"]) as? String,
                  result.count<=130 else {throw PreviewError.invalid}
            FileHandle.standardOutput.write(Data(result.utf8))
        } catch {
            FileHandle.standardError.write(Data("Trusted-mode transfer simulation failed.\n".utf8));exit(1)
        }
    }
}
