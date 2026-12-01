import type { Address, BlockObject, ReceiptObject } from "@tevm/effect"

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
const SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62"
const BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb"
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"

export interface IndexEvent {
  kind: "transaction" | "erc20-transfer" | "erc721-transfer" | "erc1155-transfer" | "erc20-approval"
  hash: string
  block: bigint
  timestamp: number
  index: number
  log: number | null
  from: string
  to: string | null
  contract: Address | null
  amount: bigint
  tokenId?: bigint
  success: boolean
}

function topicAddress(topic?: string): string | null {
  return topic && /^0x0{24}[a-f0-9]{40}$/i.test(topic) ? "0x" + topic.slice(-40).toLowerCase() : null
}

// Canonical ABI for two uint256 arrays: offsets, id count/ids, quantity count/quantities.
export function erc1155Values(signature:string, data:string) {
  if (!/^0x(?:[0-9a-f]{64})+$/i.test(data)) return []
  const words = data.slice(2).match(/.{64}/g) ?? []
  const word = (i:number)=>BigInt("0x"+words[i])
  if (signature===SINGLE) return words.length===2 ? [{tokenId:word(0),amount:word(1)}] : []
  if (signature!==BATCH || words.length<4 || word(0)!==64n) return []
  const length = (words.length-4)/2
  if (!Number.isInteger(length) || word(2)!==BigInt(length) || word(1)!==BigInt((length+3)*32) || word(length+3)!==BigInt(length)) return []
  return Array.from({length},(_,i)=>({tokenId:word(i+3),amount:word(i+length+4)}))
}

/** Read only indexed owners; an unrelated address embedded in event data never counts as a transfer. */
export function accountEvents(block:BlockObject<true>|BlockObject<false>, receipts:readonly ReceiptObject[], owner:string):IndexEvent[] {
  const target = owner.toLowerCase()
  const blockHash = block.hash.toLowerCase()
  const blockNumber = BigInt(block.number)
  const byHash = new Map(receipts.map(r=>[r.transactionHash.toLowerCase(),r]))
  const events:IndexEvent[] = []
  for (const tx of block.transactions) {
    const hash = (typeof tx === "string" ? tx : tx.hash).toLowerCase()
    const r = byHash.get(hash)
    if (!r || r.blockHash.toLowerCase() !== blockHash || BigInt(r.blockNumber) !== blockNumber) throw Error("Receipt and block do not match.")
    const common = {hash,block:blockNumber,timestamp:Number(BigInt(block.timestamp)),index:Number(BigInt(r.transactionIndex)),success:BigInt(r.status)===1n}
    if (typeof tx !== "string") {
      const from=tx.from.toLowerCase(), to=tx.to?.toLowerCase() ?? r.contractAddress?.toLowerCase() ?? null
      if (target === from || target === to) events.push({...common,kind:"transaction",from,to,contract:null,amount:BigInt(tx.value),log:null})
    }
    for (const log of r.logs) {
      if (log.removed || log.blockHash.toLowerCase() !== blockHash || log.transactionHash.toLowerCase() !== hash) continue
      const [rawSignature,first,second,id] = log.topics
      const signature = rawSignature?.toLowerCase()
      if ((signature===SINGLE || signature===BATCH) && log.topics.length===4) {
        const from=topicAddress(second), to=topicAddress(id)
        if (from && to && (target===from || target===to)) {
          for (const value of erc1155Values(signature,log.data)) {
            events.push({...common,kind:"erc1155-transfer",from,to,contract:log.address.toLowerCase() as Address,log:Number(BigInt(log.logIndex)),...value})
          }
        }
        continue
      }
      if (signature !== TRANSFER && signature !== APPROVAL) continue
      const from = topicAddress(first), to = topicAddress(second)
      if (!from || !to || (target!==from && target!==to)) continue
      const base = {...common,from,to,contract:log.address.toLowerCase() as Address,log:Number(BigInt(log.logIndex))}
      if (log.topics.length===3 && /^0x[0-9a-f]{64}$/i.test(log.data)) {
        if (signature===TRANSFER) events.push({...base,kind:"erc20-transfer",amount:BigInt(log.data)})
        else if (target===from) events.push({...base,kind:"erc20-approval",amount:BigInt(log.data)})
      } else if (signature===TRANSFER && log.topics.length===4 && id && /^0x[0-9a-f]{64}$/i.test(id) && log.data==="0x") {
        events.push({...base,kind:"erc721-transfer",amount:1n,tokenId:BigInt(id)})
      }
    }
  }
  return events.reverse()
}
