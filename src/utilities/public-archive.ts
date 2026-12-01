// The public SQD Base dataset identifies candidate block heights. The utility rereads each
// selected block and verifies balances and ownership on Base. No third-party SDK or key.
import type { IndexKind } from "./index-reader.vibe"

const portal = "https://portal.sqd.dev/datasets/base-mainnet/stream"
const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
const approve = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"
const single = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62"
const batch = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb"
const MAX_BYTES = 512_000

export interface CandidateBlock {number:number; hash:string}
export interface PublicWindow {from:number; headHash:string; candidates:CandidateBlock[]}

async function limited(response:Response) {
  if (!response.ok || !response.body) throw Error("Public archive HTTP "+response.status+".")
  const reader=response.body.getReader(), parts:Uint8Array[]=[]
  let length=0
  try {
    for (;;) {
      const next=await reader.read()
      if(next.done) break
      length+=next.value.length
      if(length>MAX_BYTES) throw Error("Archive window exceeded its budget.")
      parts.push(next.value)
    }
  } finally { await reader.cancel().catch(()=>{}) }
  const bytes=new Uint8Array(length)
  let offset=0
  for(const part of parts){bytes.set(part,offset);offset+=part.length}
  return new TextDecoder().decode(bytes)
}

/** An incomplete window is never an empty result. The caller falls back to canonical receipts. */
export async function discoverPublicBlocks(kind:IndexKind,owner:string,top:number,signal:AbortSignal):Promise<PublicWindow> {
  const target = owner.toLowerCase()
  const from = Math.max(0,top-2047)
  const address = "0x"+target.slice(2).padStart(64,"0")
  const logs = kind==="allowances" ? [{topic0:[approve],topic1:[address]}] : [
    {topic0:[transfer],topic1:[address]}, {topic0:[transfer],topic2:[address]},
    ...(kind==="collectibles" ? [{topic0:[single,batch],topic2:[address]},{topic0:[single,batch],topic3:[address]}] : [])
  ]
  const transactions = kind==="history" ? [{from:[target]},{to:[target]}] : []
  const candidates:CandidateBlock[]=[]
  let next=from, headHash=""
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(3500)])
  for(let part=0;part<8 && next<=top;part++) {
    const response=await fetch(portal,{method:"POST",headers:{"content-type":"application/json"},signal:deadline,
      body:JSON.stringify({type:"evm",fromBlock:next,toBlock:top,
        fields:{block:{number:true,hash:true},log:{address:true},transaction:{hash:true}},logs,transactions})})
    const text=await limited(response)
    let last=next-1
    for(const line of text.trim().split("\n")) {
      if(!line) continue
      const entry=JSON.parse(line)
      const number=entry?.header?.number,hash=entry?.header?.hash
      if(!Number.isSafeInteger(number)||number<=last||number<next||number>top||typeof hash!=="string"||!/^0x[\da-f]{64}$/i.test(hash)) throw Error("Malformed public archive page.")
      last=number
      if(entry.logs!==undefined&&!Array.isArray(entry.logs)||entry.transactions!==undefined&&!Array.isArray(entry.transactions)) throw Error("Malformed archive events.")
      if(entry.logs?.length||entry.transactions?.length) candidates.push({number,hash:hash.toLowerCase()})
      if(number===top) headHash=hash.toLowerCase()
    }
    if(last<next) throw Error("Archive returned an incomplete window.")
    next=last+1
  }
  if(!headHash||next<=top) throw Error("Archive coverage is incomplete.")
  return {from,headHash,candidates}
}
