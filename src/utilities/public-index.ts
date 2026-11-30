// Drop-in implementation of the utilities' indexer. The caller supplies its existing Tevm
// runtime and curated token registry. Each instance owns its cursors; create one per report.
import { discoverPublicBlocks } from "./public-archive.ts"
import { readPublicIndex, type IndexKind, type IndexOptions } from "./index-reader.vibe"

type Run = (program:ReturnType<typeof readPublicIndex>) => Promise<AwaitedResult>
type AwaitedResult = import("effect/Effect").Success<ReturnType<typeof readPublicIndex>>
type Known = {readonly address:string; readonly symbol:string; readonly name:string; readonly decimals:number}

export function publicIndexer(run:Run, known:readonly Known[], options:IndexOptions={}) {
  // One in-flight query serves both the transfers and transactions sections. A new report
  // rereads the safe head; a long-lived host never keeps a wallet's old balances indefinitely.
  const memo = new Map<string,{at:number, read:Promise<AwaitedResult>}>()
  const pages = new Map<IndexKind,AwaitedResult>()
  const load = (kind:IndexKind, owner:string) => {
    const key = kind+":"+owner.toLowerCase()
    const cached = memo.get(key)
    if (cached && Date.now()-cached.at < 10000) return cached.read
    if (memo.size>=12) {
      const first=memo.keys().next().value
      if (first!==undefined) memo.delete(first)
    }
    const read = run(readPublicIndex(kind,owner,{discover:discoverPublicBlocks,...options,tokens:known.map(token=>token.address)}))
        .then(page=>{ pages.set(kind,page);return page })
        .catch(cause=>{ if(memo.get(key)?.read===read) memo.delete(key);throw cause })
    memo.set(key,{at:Date.now(),read})
    return read
  }
  const tokenLabel = (symbol:string, decimals:number|null, address:string) =>
    decimals===null ? (symbol||address)+" (raw units)" : symbol || address
  return {
    scope(kind:IndexKind) {
      const page=pages.get(kind)
      if (!page) return null
      const limit = page.capped || page.unreadable ?
        " "+page.capped+" additional candidates and "+page.unreadable+" unreadable contracts." : ""
      const coverage = {history:"Direct transactions and ERC-20 transfers",collectibles:"ERC-721 and ERC-1155 transfers, checked on-chain",allowances:"ERC-20 approvals, checked against allowance",portfolio:"Watched tokens and ERC-20 transfers, checked against balanceOf"}[kind]
      const message = coverage+". Base blocks "+page.fromBlock.toLocaleString("en-US")+"–"+page.toBlock.toLocaleString("en-US")+
        ". State at "+page.asOfBlock.toLocaleString("en-US")+". Read from "+page.source+"."+limit
      return {message,before:page.nextBefore,asOf:page.asOfBlock}
    },
    async tokens(owner:string) {
      return (await load("portfolio",owner)).portfolio.map(t=>({
        address:t.contract,symbol:tokenLabel(t.symbol,t.decimals,t.contract),
        name:known.find(k=>k.address.toLowerCase()===t.contract)?.name ?? t.contract,decimals:t.decimals ?? 0,balance:t.balance
      }))
    },
    async transactions(owner:string) {
      return (await load("history",owner)).transactions.filter(t=>t.kind==="transaction").map(t=>({
        hash:t.hash,time:t.timestamp,from:t.from,to:t.to,wei:t.amount,ok:t.success,method:""
      }))
    },
    async transfers(owner:string) {
      const page = await load("history",owner)
      const tokens = new Map(page.transferTokens.map(t=>[t.contract,t]))
      return page.transactions.filter(t=>t.kind==="erc20-transfer" && t.contract && t.to).map(t=>{
        const token=tokens.get(t.contract!)
        return {hash:t.hash,time:t.timestamp,from:t.from,to:t.to!,token:t.contract!,
          symbol:tokenLabel(token?.symbol??"",token?.decimals??null,t.contract!),decimals:token?.decimals??0,units:t.amount}
      })
    },
    async nfts(owner:string) {
      return (await load("collectibles",owner)).collectibles.map(t=>({
        collection:t.contract,name:t.symbol||t.contract,id:t.tokenId,standard:t.standard
      }))
    },
    async approvals(owner:string) {
      return (await load("allowances",owner)).allowances.map(t=>({token:t.contract,spender:t.spender}))
    },
    async searchTokens(query:string) {
      const text = query.trim().toLowerCase()
      return known.filter(t=>text && (t.address.toLowerCase() === text || t.symbol.toLowerCase().includes(text) || t.name.toLowerCase().includes(text)))
        .map(t=>({address:t.address,symbol:t.symbol,name:t.name}))
    }
  }
}
