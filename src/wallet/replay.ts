import ReplayWorker from "./replay-worker.ts?worker&inline"
import type { WalletTransaction } from "./operations.vibe"
export type ReplayRequest={kind:"transaction";hash:string}|{kind:"preview";from:string;tx:WalletTransaction}
export interface ReplayResult {status:string;gasUsed:string;calls:number;blockNumber:string}

function run(request:ReplayRequest,signal?:AbortSignal):Promise<ReplayResult> {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted) { reject(new Error("Replay cancelled."));return }
    const worker=new ReplayWorker()
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);worker.terminate()}
    const fail=(message:string)=>{cleanup();reject(new Error(message))}
    const abort=()=>fail("Replay cancelled.")
    // A transaction deep in a block can need 500 reads, at 12 a second. The reader can leave at any time.
    const timer=setTimeout(()=>fail("Local replay timed out while reading Base state."),request.kind==="preview"?25000:120000)
    signal?.addEventListener("abort",abort,{once:true})
    worker.onerror=()=>fail("The local Tevm replay engine could not start.")
    worker.onmessage=({data})=>{cleanup();if(data.ok)resolve(data.value);else reject(new Error(data.message))}
    worker.postMessage(request)
  })
}
export const replayBaseTransaction=(hash:string,signal?:AbortSignal)=>run({kind:"transaction",hash},signal)
export const previewBaseTransaction=(from:string,tx:WalletTransaction)=>run({kind:"preview",from,tx})
