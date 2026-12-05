import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:net"
import { Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpTransport, Transport, getAccounts, sendTransaction, waitForTransactionReceipt } from "@tevm/effect"
import { readExplorer } from "../src/explorer/reader.vibe"
import { href } from "../src/explorer/model.vibe"
import { locationQuery, parseRoute } from "../src/explorer/route.ts"

const blockHash = "0xf7a96e76fc755d3df0c67d278c46fb2683011517cad50576380f515eaa3a4dd6"
const transfer = "0x6713b7dbd90a01da6d17cbbe59768afecc8d681ee01031adc4545851ca8ad05a"
const sender = "0xc518d65b3c1685d1e3198aff60045835598f719c"
const rt = rpc => ManagedRuntime.make(HttpTransport(rpc).pipe(Layer.provide(FetchHttpClient.layer)))
const lookup = (runtime,query) => runtime.runPromise(readExplorer(query))
const props = page => Object.fromEntries(page.fields.map(item=>[item.name,item.cell.value]))

test("share links preserve pages and reject ambiguous ranges",()=>{
  assert.deepEqual(parseRoute(locationQuery(href("0000042"))),{query:"42",before:undefined,page:1})
  assert.deepEqual(parseRoute(locationQuery(href(sender,{before:16n}))),{query:sender,before:16n,page:1})
  assert.deepEqual(parseRoute(locationQuery(href(blockHash,{page:3}))),{query:blockHash,before:undefined,page:3})
  for (const value of ["%zz","0x123","12?before=2","?page=2","?before=2&before=3","?unrelated=x","?before=-1",sender+"?page=2"]) {
    assert.equal(parseRoute(value),undefined,value)
  }
  assert.equal(locationQuery("#/explorers"),undefined)
})

test("real local RPC supplies mined receipts, address history and explicit wrong-chain errors",async t=>{
  const reservation = createServer().listen(0,"127.0.0.1")
  await once(reservation,"listening")
  const port = reservation.address().port
  await new Promise(done=>reservation.close(done))
  const anvil = spawn(process.env.ANVIL || "anvil",["--chain-id","8453","--port",String(port),"--host","127.0.0.1","--slots-in-an-epoch","2"],{stdio:["ignore","pipe","pipe"]})
  t.after(()=>anvil.kill())
  await new Promise((done,reject)=>{
    anvil.once("error",reject)
    anvil.once("exit",code=>reject(Error("Anvil exited "+code)))
    anvil.stdout.on("data",chunk=>{if(String(chunk).includes("Listening on")) done()})
  })
  const runtime = rt("http://127.0.0.1:"+port)
  t.after(()=>runtime.dispose())
  const rpc = (method,params) => runtime.runPromise(Transport.use(service=>service.request(method,params)))
  const [from,to] = await runtime.runPromise(getAccounts())
  const hash=await runtime.runPromise(sendTransaction({from,to,value:1000000000n}))
  const receipt=await runtime.runPromise(waitForTransactionReceipt(hash))
  await rpc("anvil_mine",["0xa"])
  const tx = await lookup(runtime,hash)
  assert.equal(props(tx).Status,"Succeeded")
  assert.equal(props(tx).Value,"0.000000001 ETH")
  const block = await lookup(runtime,locationQuery(tx.fields.find(f=>f.name==="Block").cell.target))
  assert.equal(block.subtitle,receipt.blockHash)
  const txRow = block.sections[0].rows.find(row=>row[0].value===hash)
  assert.ok(txRow,"expected tx "+hash+" in block rows: "+JSON.stringify(block.sections[0].rows))
  assert.equal(txRow[1].value.toLowerCase(),from.toLowerCase())
  assert.equal(txRow[2].value.toLowerCase(),to.toLowerCase())
  assert.equal(txRow[3].value,"0.000000001 ETH")
  const address = await lookup(runtime,to+"?before=1")
  assert.match(address.range,/Scanned blocks 0–1/)
  assert.equal(address.sections[0].rows[0][1].value,hash)
  const empty = await lookup(runtime,to+"?before=0")
  assert.equal(empty.sections[0].rows.length,0)
  assert.equal(empty.pages.some(p=>p.value==="Older blocks"),false)
  await assert.rejects(lookup(runtime,"999999999999999999"),/Block not found/)
  await assert.rejects(lookup(runtime,"0x"+"fa".repeat(32)),/No Base transaction or block/)
  await rpc("anvil_setChainId",[1])
  await assert.rejects(lookup(runtime,""),/Wrong network/)
})

const base = process.env.ARCADE_EXPLORER_RPC
test("Base mainnet block/hash, transaction logs and bounded historical balance", {skip:!base},async t=>{
  const runtime = rt(base)
  t.after(()=>runtime.dispose())
  const latest = await lookup(runtime,"")
  const recent=latest.sections[0].rows
  assert.equal(recent.length,8)
  const older=await lookup(runtime,locationQuery(latest.pages.find(p=>p.value==="Older blocks").target))
  assert.equal(Number(recent.at(-1)[0].value.replace(/[# ,]/g,""))-1,Number(older.sections[0].rows[0][0].value.replace(/[# ,]/g,"")))
  const byHeight = await lookup(runtime,"45000000")
  assert.equal(byHeight.subtitle,blockHash)
  assert.equal(props(byHeight).Transactions,"202")
  const byHash = await lookup(runtime,blockHash+"?page=2")
  assert.equal(byHash.subtitle,blockHash)
  assert.notEqual(byHash.sections[0].rows[0][0].value,byHeight.sections[0].rows[0][0].value)
  const tx = await lookup(runtime,transfer)
  assert.equal(props(tx).Status,"Succeeded")
  assert.equal(props(tx).From,sender)
  assert.equal(tx.logs.length,3)
  assert.equal(tx.logs[0].fields.find(f=>f.name==="Topic 0").cell.value,"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")
  const account=await lookup(runtime,sender+"?before=45000000")
  assert.match(props(account)["ETH balance"],/ ETH$/)
  assert.match(account.range,/44,999,993–45,000,000/)
  assert.ok(account.sections[0].rows.some(row=>row[1].value===transfer))
  t.diagnostic("Verified the safe head "+recent[0][0].value+", historical block 45,000,000, its three-log receipt and sender history.")
})
