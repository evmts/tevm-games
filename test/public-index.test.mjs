import test from "node:test"
import assert from "node:assert/strict"
import { Layer, ManagedRuntime } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { HttpTransport } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { accountEvents, erc1155Values } from "../src/utilities/index-events.ts"
import { publicIndexer } from "../src/utilities/public-index.ts"
import { readPublicIndex } from "../src/utilities/index-reader.vibe"

const token = {address:"0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",symbol:"USDC",decimals:6,name:"USD Coin"}
const owner = "0x51c72848c68a965f66fa7a88855f9f7784502a7f"
const sender = "0xc518d65b3c1685d1e3198aff60045835598f719c"
const approvedBy = "0x4c11239a27eedc048e22b5c163ced020cd77e3d8"
const collector = "0x787fd1dc3b533171781e4ae1a563c1ac7b4435e4"
const hash = "0x6713b7dbd90a01da6d17cbbe59768afecc8d681ee01031adc4545851ca8ad05a"

test("indexer rejects an inconsistent receipt set and matches mixed-case hashes and owners",()=>{
  const block={hash:"0x1",number:"0x1",timestamp:"0x1",transactions:[{hash:"0x2"}]}
  assert.throws(()=>accountEvents(block,[],owner),/Receipt and block/)
  const mixedOwner="0x51C72848C68A965F66FA7A88855F9F7784502A7F"
  const txHash="0x"+"ab".repeat(32)
  const blockHash="0x"+"cd".repeat(32)
  const events=accountEvents(
    {hash:blockHash.toUpperCase(),number:"0x10",timestamp:"0x64",transactions:[{hash:txHash.toUpperCase(),from:mixedOwner,to:sender,value:"0x1"}]},
    [{transactionHash:txHash,blockHash,blockNumber:"0x010",transactionIndex:"0x0",status:"0x1",logs:[{
      removed:false,blockHash,transactionHash:txHash,address:token.address.toUpperCase(),logIndex:"0x0",
      topics:["0xDDF252AD1BE2C89B69C2B068FC378DAA952BA7F163C4A11628F55A4DF523B3EF","0x000000000000000000000000"+owner.slice(2),"0x000000000000000000000000"+sender.slice(2)],
      data:"0x"+"0".repeat(63)+"5"
    }]}],
    mixedOwner
  )
  assert.equal(events.length,2)
  assert.equal(events[0].kind,"erc20-transfer")
  assert.equal(events[0].amount,5n)
  assert.equal(events[1].kind,"transaction")
})

test("ERC-1155 batch preserves token IDs, quantities and rejects inconsistent offsets",()=>{
  const signature="0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb"
  const data=words=>"0x"+words.map(v=>v.toString(16).padStart(64,"0")).join("")
  assert.deepEqual(erc1155Values(signature,data([64,160,2,701,702,2,5,42])),[{tokenId:701n,amount:5n},{tokenId:702n,amount:42n}])
  assert.deepEqual(erc1155Values(signature,data([64,160,2,701,702,3,5,42])),[])
  assert.deepEqual(erc1155Values(signature,data([64,160,2,701])),[])
})

const url=process.env.ARCADE_EXPLORER_RPC
test("historical Base receipts, balances, NFT ownership and ERC-20 allowances", {skip:!url,timeout:90000},async t=>{
  const platform=Layer.merge(FetchHttpClient.layer,Layer.succeed(HttpClient.TracerPropagationEnabled,false))
  const rt=ManagedRuntime.make(Layer.merge(VoltaireAbiCodecLive,HttpTransport(url).pipe(Layer.provideMerge(platform))))
  t.after(()=>rt.dispose())
  const run=e=>rt.runPromise(e)
  const settings = {before:45000000n,asOf:45000000n,blocks:1}
  const index=publicIndexer(run,[token],settings)
  const transfer=(await index.transfers(owner)).find(item=>item.hash===hash && item.token===token.address && item.to===owner)
  assert.ok(transfer)
  assert.equal(transfer.token,token.address)
  assert.equal(transfer.decimals,6)
  assert.equal(transfer.symbol,"USDC")
  assert.equal(transfer.units,BigInt("0x186e83399"))
  assert.equal((await index.transactions(sender)).find(t=>t.hash===hash).ok,true)
  assert.match(index.scope("history").message,/45,000,000/)
  assert.equal(index.scope("history").before,44999999n)
  const portfolio=await index.tokens(owner)
  const usdc=portfolio.find(t=>t.address===token.address)
  assert.ok(usdc?.balance>0n)
  const nfts=await index.nfts(collector)
  assert.ok(nfts.some(n=>n.collection==="0x827922686190790b37229fd06084350e74485b72" && n.id===BigInt("0x040c22b6")))
  const multi=await index.nfts("0x653e1defba145d44406b61143b613e1d7210d8fc")
  assert.ok(multi.some(n=>n.standard==="ERC-1155" && n.collection==="0x7a90f7becd24c5ac76f0a6e6b4abe7b7deb2525d" && n.id===3n))
  const approvals=await index.approvals(approvedBy)
  assert.ok(approvals.some(a=>a.token==="0xb4abecc3f9f67ec911dedfdfb9a3684c719985ea" && a.spender==="0x196f77f8cfa19589b8787f64f9c750ae63632701"))
  const revoked=await index.approvals("0x9afeb0e58fa2c76404c3c45ef7ca5c0503cbaa53")
  assert.ok(!revoked.some(a=>a.token==="0x6b67aac5e7456cf47d8901ba2cef01a89002973e" && a.spender==="0xa6d2351d519c0f5576c18628eed5c69d9943dcd8"))
  assert.equal((await index.searchTokens("USD")).length,1)
  // The normal production adapter can discover a broad page or scan all receipts in a
  // smaller window. Either source must find this canonical transaction at the boundary.
  const production=publicIndexer(run,[token],{before:45000000n,asOf:45000000n})
  const candidate=(await production.approvals(approvedBy)).find(a=>a.spender==="0x196f77f8cfa19589b8787f64f9c750ae63632701")
  assert.ok(candidate,"real candidate page")
  t.diagnostic(production.scope("allowances").message)
  const fresh=await run(readPublicIndex("portfolio",owner,{tokens:[token.address],blocks:1}))
  assert.ok(fresh.asOfBlock>45000000n)
  assert.equal(typeof fresh.ethBalance,"bigint")
  t.diagnostic("Verified block 45,000,000 and live safe block "+fresh.asOfBlock)
})
