import assert from "node:assert/strict"
import test from "node:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer as serveHttp } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { DatabaseSync } from "node:sqlite"
import { Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { AbiCodec, HttpTransport, Transport, readContract } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { roleWallets, request, testBoundary } from "./role-signer.fixture.mjs"
import { openOperator } from "../agent/operator.mjs"
import { nodeGameLayer } from "../agent/runtime.mjs"
import { stateAfter } from "../channel/Rules.vibe"
import { publishGame } from "../network/agent.vibe"
import { connectNetwork } from "../network/client.vibe"
import { nodeSqlite } from "../network/platform.ts"
import { serveRelay } from "../network/relay.vibe"
import { sqlEventStore } from "../network/store.vibe"
import abi from "../generated/lobby.json" with { type: "json" }
import deployment from "../generated/deployment.json" with { type: "json" }
import games from "../generated/games.json" with { type: "json" }

const zero = "0x" + "00".repeat(20)
const hexOf = value => typeof value === "string" ? value.toLowerCase() : "0x" + Buffer.from(value).toString("hex")
// A codec may decode a struct as an object or as a positional array.
const GAME = ["rules","rulesCodeHash","initialStateHash","settingsHash","mode","status"]
const SETTLEMENT = ["mode","result","eventCount","eventStreamCommitment","finalStateHash","settlementDigest"]
const fieldOf = (names, record, name) => Array.isArray(record) ? record[names.indexOf(name)] : record[name]

test("the operator notices a terminal move, settles it once from the hub and resumes after a restart", {timeout: 180000}, async t => {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const port = probe.address().port
  await new Promise(done => probe.close(done))
  const proc = spawn(process.env.ANVIL || "anvil", ["--host","127.0.0.1","--chain-id","8453","--port",String(port)], {stdio:["ignore","pipe","pipe"]})
  t.after(() => proc.kill())
  await new Promise((resolve,reject) => {
    proc.on("error",reject)
    proc.once("exit",n=>reject(new Error("Anvil exited " + n)))
    for (const output of [proc.stdout,proc.stderr]) output.on("data", chunk => { if (String(chunk).includes("Listening on")) resolve() })
  })
  const rpc = "http://127.0.0.1:" + port
  const gameLayer = Layer.isLayer(nodeGameLayer) ? nodeGameLayer : await nodeGameLayer()
  const chain = ManagedRuntime.make(Layer.mergeAll(
    VoltaireAbiCodecLive, gameLayer, HttpTransport(rpc).pipe(Layer.provide(FetchHttpClient.layer))
  ))
  t.after(() => chain.dispose())
  const call = (method,params=[]) => chain.runPromise(Transport.use(service=>service.request(method,params)))
  const accounts = await call("eth_accounts")
  const wallets = await roleWallets(t,call,rpc)
  const {hub,deployer} = wallets
  const payout = accounts[4]
  // Anvil can answer eth_sendTransaction before the block that holds it is readable.
  const receiptOf = async hash => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const receipt = await call("eth_getTransactionReceipt",[hash])
      if (receipt) return receipt
      await new Promise(done => setTimeout(done, 25))
    }
    throw new Error("No receipt for " + hash)
  }
  const keccak = bytes => chain.runPromise(AbiCodec.use(codec=>codec.keccak256(bytes)))
  const lobbyRead = (functionName,args=[]) => chain.runPromise(readContract({address:config.lobby,abi,functionName,args}))
  const gameCode = async runtime => {
    const initial = await chain.runPromise(stateAfter({runtime}))
    return (await chain.runPromise(publishGame(runtime, initial))).data
  }
  const artifacts = [
    await chain.runPromise(AbiCodec.use(codec=>codec.encodeDeployData(abi,deployment.GameLobby,[[hub,payout,zero,5n,10n,3600n,3600n]]))),
    await gameCode(games.lines.runtime), await gameCode(games.takeaway.runtime)
  ]
  const approvals = await Promise.all(artifacts.map(async (data,n)=>({nonce:String(n),initCodeHash:await keccak(data)})))
  const deploySigner = await wallets.start("deployer",{approvals})
  await testBoundary(deploySigner)
  const deployTx = {from:deployer,data:artifacts[0],value:"0x0"}
  const deny = async (signer,tx)=>assert.equal((await request(signer.url,"eth_sendTransaction",[tx])).error.code,-32000)
  for (const change of [{to:hub},{value:"0x1"},{from:hub},{data:artifacts[1]},{nonce:"0x1"},{gas:"0x1000001"},{authorizationList:[]}]) {
    await deny(deploySigner,{...deployTx,...change})
  }
  assert.deepEqual(await wallets.unlocks(),[])
  const contracts = []
  for (const data of artifacts) {
    const result = await request(deploySigner.url,"eth_sendTransaction",[{from:deployer,data}])
    assert.equal(result.error,undefined,JSON.stringify(result.error))
    const receipt = await receiptOf(result.result)
    assert.equal(receipt.status,"0x1")
    assert.equal(receipt.from.toLowerCase(),deployer)
    assert.equal(receipt.to,null)
    contracts.push(receipt.contractAddress.toLowerCase())
  }
  await deny(deploySigner,deployTx)
  const config={rpc,firstBlock:0,lobby:contracts[0],rules:{lines:contracts[1],takeaway:contracts[2]}}
  const hubSigner=await wallets.start("hub",{lobby:config.lobby})
  await testBoundary(hubSigner)
  for (const change of [{to:deployer},{to:undefined},{value:"0x1"},{from:deployer},{}]) {
    await deny(hubSigner,{from:hub,to:config.lobby,data:artifacts[0],...change})
  }
  assert.deepEqual(await wallets.unlocks(),["deployer","deployer","deployer"])
  const builtins = {lines:await keccak(games.lines.runtime), takeaway:await keccak(games.takeaway.runtime)}

  // The hub relay, reached over HTTP exactly as the operator reaches a deployed one.
  const platform = Layer.merge(FetchHttpClient.layer,gameLayer)
  const db = new DatabaseSync(":memory:")
  t.after(()=>db.close())
  const store = await Effect.runPromise(sqlEventStore(nodeSqlite(db)))
  const relay = await serveRelay({config,store,platform,builtins})
  const http = serveHttp(async (req,res) => {
    let body = ""
    for await (const part of req) body += part
    const response = await relay({method:req.method,path:req.url,body:body || null})
    res.writeHead(response.status);res.end(response.body)
  }).listen(0,"127.0.0.1")
  await once(http,"listening")
  t.after(()=>http.close())
  const relayUrl = "http://127.0.0.1:" + http.address().port

  const connect = async account => {
    const wallet = {request:async ({method,params}) => {
      if (method === "eth_requestAccounts") return [account]
      const result = await call(method,params)
      if (method === "eth_sendTransaction") await call("anvil_mine",["0x50"])
      return result
    }}
    const client = await connectNetwork({config,wallet,platform,relay,builtins})
    t.after(()=>client.dispose())
    return client
  }
  const p1 = await connect(accounts[0]), p2 = await connect(accounts[1])
  const q = await p1.lobbies.quote({kind:"create-lobby",game:"lines"})
  const {matchId} = await p1.lobbies.create({game:"lines",quoteId:q.quoteId},()=>{})
  const q2 = await p2.lobbies.quote({kind:"join-lobby",lobbyId:matchId})
  await p2.lobbies.join({lobbyId:matchId,quoteId:q2.quoteId},()=>{})
  const id = BigInt(matchId.split(":")[2])
  const moves = [0,3,1,4,2]
  const play = seq => [p1,p2][seq % 2].matches.submit({matchId,seq,seat:seq % 2,moveData:"0x0"+moves[seq]})
  for (let seq = 0; seq < 4; seq++) await play(seq)

  const directory = await mkdtemp(join(tmpdir(),"arcade-operator-"))
  t.after(() => rm(directory,{recursive:true,force:true}))
  const outcomes = []
  let settled
  const done = new Promise(resolve => { settled = resolve })
  const open = () => openOperator({
    directory, network:config, relay:relayUrl, signerRpc:hubSigner.url, builtins,
    pollInterval:"200 millis", confirmInterval:"200 millis",
    onOutcome: outcome => { outcomes.push(outcome); settled(outcome) }
  })
  const first = await open()
  t.after(() => first.close())
  assert.equal(await first.hub(), hub.toLowerCase())
  // Discovery reads Base, not local state: the running match is active and nothing is settled.
  assert.deepEqual((await first.active()).map(match => match.matchId),[matchId])
  assert.deepEqual(await first.sweep(),[])
  assert.equal(BigInt(fieldOf(GAME,await lobbyRead("getGame",[id]),"status")),2n)

  // Base's safe head trails the tip. Keep the local chain moving while the operator confirms.
  const miner = setInterval(() => { call("anvil_mine",["0x50"]).catch(() => {}) },250)
  t.after(() => clearInterval(miner))
  const before = { p1:BigInt(await call("eth_getBalance",[accounts[0],"latest"])), p2:BigInt(await call("eth_getBalance",[accounts[1],"latest"])) }
  first.start()
  // The terminal move arrives while the operator is polling. Nobody tells it.
  await play(4)
  const outcome = await done
  assert.equal(outcome.status,"settled",outcome.detail)
  assert.equal(outcome.matchId,matchId)
  assert.match(outcome.detail,/^0x[0-9a-f]{64}$/)

  // The receipt: one successful settle, from the hub, to the lobby, carrying no value.
  const receipt = await receiptOf(outcome.detail)
  assert.equal(receipt.status,"0x1")
  assert.equal(receipt.from.toLowerCase(),hub.toLowerCase())
  assert.equal(receipt.to.toLowerCase(),config.lobby)
  assert.equal(BigInt((await call("eth_getTransactionByHash",[outcome.detail])).value),0n)
  // Base records exactly the canonical stream the relay holds.
  const last = (await Effect.runPromise(store.load(matchId))).events.at(-1)
  assert.equal(last.result,1)
  const record = await lobbyRead("getSettlement",[id])
  assert.equal(hexOf(fieldOf(SETTLEMENT,record,"eventStreamCommitment")),last.head)
  assert.equal(BigInt(fieldOf(SETTLEMENT,record,"eventCount")),5n)
  assert.equal(hexOf(fieldOf(SETTLEMENT,record,"finalStateHash")),await keccak(last.state))
  assert.equal(BigInt(fieldOf(SETTLEMENT,record,"result")),1n)
  assert.equal(BigInt(fieldOf(GAME,await lobbyRead("getGame",[id]),"status")),3n)
  // Both fees are the hub's. Neither player paid anything after the final move.
  assert.equal(await lobbyRead("credits",[payout]),10n)
  assert.equal(await lobbyRead("escrowed"),0n)
  assert.equal(BigInt(await call("eth_getBalance",[accounts[0],"latest"])),before.p1)
  assert.equal(BigInt(await call("eth_getBalance",[accounts[1],"latest"])),before.p2)

  // More passes of the running operator send nothing.
  const nonce = await call("eth_getTransactionCount",[hub,"latest"])
  await first.sweep()
  await first.close()

  // A restarted operator rediscovers from Base, finds nothing left and sends nothing.
  const second = await open()
  t.after(() => second.close())
  assert.deepEqual(await second.active(),[])
  assert.deepEqual(await second.sweep(),[])
  assert.equal(await call("eth_getTransactionCount",[hub,"latest"]),nonce)
  assert.equal(await lobbyRead("credits",[payout]),10n)
  assert.equal(outcomes.filter(entry => entry.status === "settled").length,1)
  assert.deepEqual(await wallets.unlocks(),["deployer","deployer","deployer","hub"])
  await hubSigner.close()
  await assert.rejects(second.hub(), err=>{
    const message=String(err)
    return message.includes("private signer") && !message.includes(hubSigner.url)
  })
})
