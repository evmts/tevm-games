import assert from "node:assert/strict"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpTransport, getBlockByNumber } from "@tevm/effect"
import { wasmCallEngine, WasmSource, ReplayMeterNoop } from "@tevm/effect/replay"
import { CustomTransport } from "voltaire-effect/transport"
import { walletIdentity, readBalance, submitReviewed } from "../src/wallet/operations.vibe"
import { previewAtHead, replayConfirmed } from "../src/wallet/fork.vibe"

test("a Base wallet previews locally and rechecks the reviewed identity before broadcasting", {timeout:30000},async t=>{
  const node=spawn(process.env.ANVIL || "anvil",["--host","127.0.0.1","--port","0","--chain-id","8453"],{stdio:["ignore","pipe","ignore"]})
  t.after(()=>{node.kill()})
  const url=await new Promise((resolve,reject)=>{
    let log=""
    node.on("error",reject)
    node.once("exit",()=>reject(new Error("Anvil exited during startup.")))
    node.stdout.on("data",bytes=>{log+=bytes;const match=log.match(/Listening on (127\.0\.0\.1:\d+)/);if(match)resolve("http://"+match[1])})
  })
  const rpc=async(method,params=[])=>{
    const res=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})})
    const body=await res.json();if(body.error)throw new Error(body.error.message);return body.result
  }
  const [account,target,contract]=await rpc("eth_accounts")
  const tx={to:target,value:"0x1"}
  const wasm=wasmCallEngine(WasmSource.Bytes({bytes:readFileSync(new URL(import.meta.resolve("@tevm/effect/zevm-call.wasm")))}))
  const local=Layer.mergeAll(wasm,ReplayMeterNoop,Layer.provide(HttpTransport(url),FetchHttpClient.layer))
  const onFork=e=>Effect.runPromise(Effect.provide(e,local))
  assert.equal((await onFork(previewAtHead(account,tx))).status,"success")
  await rpc("anvil_setCode",[contract,"0x60006000fd"])
  await rpc("evm_mine")
  await assert.rejects(onFork(previewAtHead(account,{to:contract})),/reject/i)
  let identity=account
  let chain="0x2105"
  let sent=0
  let changeOnEstimate=false
  const wallet=CustomTransport({async request({method,params}){
    if (method==="eth_accounts" || method==="eth_requestAccounts")return [identity]
    if (method==="eth_chainId")return chain
    if (method==="eth_sendTransaction")sent++
    if (method==="eth_estimateGas" && changeOnEstimate) identity=target
    return rpc(method,params)
  }})
  const run=e=>Effect.runPromise(Effect.provide(e,wallet))
  assert.deepEqual(await run(walletIdentity(false)),{address:account,chainId:chain})
  assert.equal(Number(await run(readBalance(account))),10000)
  await assert.rejects(run(submitReviewed(tx,target,()=>true)))
  chain="0x1"
  await assert.rejects(run(submitReviewed(tx,account,()=>true)))
  chain="0x2105"
  await assert.rejects(run(submitReviewed(tx,account,()=>false)))
  await assert.rejects(run(submitReviewed({to:"0x"+"0".repeat(40)},account,()=>true)))
  changeOnEstimate=true
  await assert.rejects(run(submitReviewed(tx,account,()=>true)))
  identity=account;changeOnEstimate=false
  assert.equal(sent,0)
  const hash=await run(submitReviewed(tx,account,()=>true))
  const receipt=await rpc("eth_getTransactionReceipt",[hash])
  assert.equal(receipt.status,"0x1")
  assert.equal(sent,1)
  const replay=await onFork(replayConfirmed(hash))
  assert.equal(replay.status,"success")
  assert.equal(replay.calls,1)
  assert.equal((await onFork(getBlockByNumber("latest"))).hash,receipt.blockHash)
  node.kill();await once(node,"exit")
})
