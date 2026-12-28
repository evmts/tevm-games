import { parseConfig } from "../network/config.vibe"
import { chainLayer } from "../network/lobby.vibe"
import { publicGames } from "../network/catalog.vibe"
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
import { AbiCodec, HttpTransport, Transport, waitForTransactionReceipt, readContract } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { nodeGameLayer } from "../agent/runtime.mjs"
import { GameRuntime, InvalidGameCall } from "../channel/Rules.vibe"
import { stateAfter } from "../channel/Rules.vibe"
import { publishGame } from "../network/agent.vibe"
import { connectNetwork } from "../network/client.vibe"
import { nodeSqlite } from "../network/platform.ts"
import { storedOutbox } from "../network/outbox.ts"
import { liveTables, offlineTable, previewMove } from "../src/authoredNetwork.vibe"
import { CustomTransport } from "voltaire-effect/transport"
import { startWorker } from "./worker.mjs"
import { serveRelay } from "../network/relay.vibe"
import { sqlEventStore } from "../network/store.vibe"
import abi from "../generated/lobby.json" with { type: "json" }
import wasmGameAbi from "../generated/wasm-game.json" with { type: "json" }
import deployment from "../generated/deployment.json" with { type: "json" }
import games from "../generated/games.json" with { type: "json" }

const zero = "0x" + "00".repeat(20)
const noSettings = "0x" + "00".repeat(32)
const hexOf = value => typeof value === "string" ? value.toLowerCase() : "0x" + Buffer.from(value).toString("hex")
// A codec may decode a struct as an object or as a positional array.
const GAME = ["rules","rulesCodeHash","initialStateHash","settingsHash","mode","status"]
const fieldOf = (record, name) => Array.isArray(record) ? record[GAME.indexOf(name)] : record[name]
// A custom section changes a module's bytes, and so its identity, without changing its behaviour.
const variant = (runtime, tag) => runtime + "000201" + tag

test("two wallets open and finish a paid match on a published WASM game, replay its stream and pay the service recipient", {timeout: 120000}, async t => {
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const port = probe.address().port
  await new Promise(done => probe.close(done))
  const proc = spawn(process.env.ANVIL || "anvil", ["--host","127.0.0.1","--chain-id","8453","--slots-in-an-epoch","2","--port",String(port)], {stdio:["ignore","pipe","pipe"]})
  t.after(() => proc.kill())
  await new Promise((resolve,reject) => {
    proc.on("error",reject)
    proc.once("exit",n=>reject(new Error("Anvil exited " + n)))
    for (const output of [proc.stdout,proc.stderr]) output.on("data", chunk => { if (String(chunk).includes("Listening on")) resolve() })
  })
  const rpc = "http://127.0.0.1:" + port
  // The same pinned interpreter as every other host. Nothing in this test runs rules on-chain.
  const gameLayer = Layer.isLayer(nodeGameLayer) ? nodeGameLayer : await nodeGameLayer()
  const chain = ManagedRuntime.make(Layer.mergeAll(
    VoltaireAbiCodecLive, gameLayer, HttpTransport(rpc).pipe(Layer.provide(FetchHttpClient.layer))
  ))
  t.after(() => chain.dispose())
  const call = (method,params=[]) => chain.runPromise(Transport.use(service=>service.request(method,params)))
  t.diagnostic('Anvil started')
  const accounts = await call("eth_accounts")
  const mined = async tx => {
    const hash = await call("eth_sendTransaction", [{gas:"0xf00000", ...tx}])
    return chain.runPromise(waitForTransactionReceipt(hash))
  }
  const send = async tx => {
    const receipt = await mined(tx)
    assert.equal(receipt.status,"0x1")
    return receipt
  }
  // True when the node refuses the transaction or mines it as a revert.
  const refused = async tx => {
    try { return (await mined(tx)).status !== "0x1" } catch { return true }
  }
  const keccak = bytes => chain.runPromise(AbiCodec.use(codec=>codec.keccak256(bytes)))
  const encode = (name,args) => chain.runPromise(AbiCodec.use(codec=>codec.encodeFunctionData(abi,name,args)))
  const lobbyRead = (address,functionName,args=[]) => chain.runPromise(readContract({address,abi,functionName,args}))
  const published = (address,functionName) => chain.runPromise(readContract({address,abi:wasmGameAbi,functionName,args:[]}))
  const hub = accounts[2], payout = accounts[4], deployer = accounts[5]
  const lobbyCode = await chain.runPromise(AbiCodec.use(codec=>codec.encodeDeployData(abi,deployment.GameLobby,[[hub,payout,zero,5n,10n,3600n,3600n]])))
  const deploy = async data => (await send({from:deployer,data})).contractAddress
  // Publish a module exactly as an author would: the module bytes and the hash of the state
  // its own game_initial() writes, in one immutable WasmGame.
  const publish = async runtime => {
    const initial = await chain.runPromise(stateAfter({runtime}))
    const publication = await chain.runPromise(publishGame(runtime, initial))
    assert.equal(publication.moduleHash, await keccak(runtime))
    return deploy(publication.data)
  }
  // EIP-3860 limits the entire creation transaction, including the publisher's bytecode.
  const nearInitcodeLimit = "0x0061736d01000000" + "00".repeat(49150 - 8)
  await assert.rejects(chain.runPromise(publishGame(nearInitcodeLimit,"0x00")), /too large to publish/)
  t.diagnostic('Deploying contracts')
  const config = {rpc, firstBlock:0, lobby:await deploy(lobbyCode),
    rules:{lines:await publish(games.lines.runtime), takeaway:await publish(games.takeaway.runtime)}}
  const builtins = {lines:await keccak(games.lines.runtime), takeaway:await keccak(games.takeaway.runtime)}

  // The publication serves the exact module bytes, and its identity is their hash.
  assert.equal(hexOf(await published(config.rules.lines,"wasm")), games.lines.runtime)
  assert.equal(hexOf(await published(config.rules.lines,"moduleHash")), builtins.lines)
  assert.equal(hexOf(await published(config.rules.lines,"initialStateHash")), await keccak("0x" + "00".repeat(9)))
  assert.equal(hexOf(await published(config.rules.takeaway,"initialStateHash")), await keccak("0x0d00"))

  const platform = Layer.merge(FetchHttpClient.layer,gameLayer)
  const db = new DatabaseSync(":memory:")
  t.after(()=>db.close())
  const store = await Effect.runPromise(sqlEventStore(nodeSqlite(db)))
  t.diagnostic('Verifying hub deployment')
  // A hub that ships other builds than the configured publications refuses to start.
  await assert.rejects(serveRelay({config,store,platform,builtins:{lines:builtins.takeaway,takeaway:builtins.lines}}))
  const relay = await serveRelay({config,store,platform,builtins})
  await assert.rejects(serveRelay({config:{...config, rules:{lines:config.rules.takeaway, takeaway:config.rules.lines}},store,platform}))
  let prompts = 0
  const connect = async (account, link = relay, outbox, host = platform) => {
    const wallet = {request:async ({method,params}) => {
      if (method === "eth_requestAccounts") return [account]
      if (method === "eth_signTypedData_v4") prompts++
      const result = await call(method,params)
      if (method === "eth_sendTransaction") await call("anvil_mine",["0x6"])
      return result
    }}
    const client = await connectNetwork({config,wallet,platform:host,relay:link,builtins,outbox})
    t.after(()=>client.dispose())
    return client
  }
  t.diagnostic('Connecting wallets')
  const p1 = await connect(accounts[0]), p2 = await connect(accounts[1])
  await assert.rejects(p1.lobbies.quote({kind:"create-lobby",game:"lines",proof:1}))
  const q = await p1.lobbies.quote({kind:"create-lobby",game:"lines"})
  assert.equal(q.fee.amount,"5")
  const contractWallet = await connect(config.rules.lines)
  const contractQuote = await contractWallet.lobbies.quote({kind:"create-lobby",game:"lines"})
  await assert.rejects(contractWallet.lobbies.create({game:"lines",quoteId:contractQuote.quoteId},()=>{}), /signing key/)
  t.diagnostic('Creating lobby')
  const grant = await p1.lobbies.create({game:"lines",quoteId:q.quoteId},()=>{})
  const {matchId} = grant
  const lobbyGame = BigInt(matchId.split(":")[2])
  // The lobby hashed the published bytes itself and pinned that hash as the game's identity.
  const record = await lobbyRead(config.lobby,"getGame",[lobbyGame])
  assert.equal(hexOf(fieldOf(record,"rules")), config.rules.lines.toLowerCase())
  assert.equal(hexOf(fieldOf(record,"rulesCodeHash")), builtins.lines)
  assert.equal(hexOf(fieldOf(record,"initialStateHash")), await keccak("0x" + "00".repeat(9)))
  assert.equal((await p2.lobbies.list())[0].lobbyId,matchId)
  const q2 = await p2.lobbies.quote({kind:"join-lobby",lobbyId:matchId})
  t.diagnostic('Opening channel')
  const second = await p2.lobbies.join({lobbyId:matchId,quoteId:q2.quoteId},()=>{})
  assert.equal(second.seat,1)
  assert.equal(second.game,"lines")
  t.diagnostic('Signing moves')
  let posts = 0, outage = false
  const http = serveHttp(async (req,res) => {
    let body = ""
    for await (const part of req) body += part
    if (req.method === "POST") {
      posts++
      if (outage) { res.writeHead(503);res.end();return }
    }
    const response = await relay({method:req.method,path:req.url,body:body || null})
    res.writeHead(response.status);res.end(response.body)
  }).listen(0,"127.0.0.1")
  await once(http,"listening")
  t.after(()=>http.close())
  process.env.ARCADE_PUBLIC_NETWORK = JSON.stringify(config)
  process.env.ARCADE_RELAY_URL = "http://127.0.0.1:" + http.address().port
  const {openHost} = await import("../agent/host.mjs")
  const directory = await mkdtemp(join(tmpdir(),"arcade-match-"))
  const agent = await openHost(directory)
  t.after(()=>agent.close())
  const game = (await agent.call("games/list",{})).find(row=>row.name==="Lines").id
  assert.equal(game, builtins.lines)
  const invoke = (name,input) => agent.run("return done(await ctx.call("+JSON.stringify(name)+","+JSON.stringify(input)+"))")
  // The first three moves meet the three ways a connection fails around a signature.
  const recorded = async () => (await Effect.runPromise(store.load(matchId)))?.events ?? []
  const device = () => {
    const disk = new Map()
    return storedOutbox({get:key=>disk.get(key) ?? null, set:(key,value)=>value === null ? disk.delete(key) : disk.set(key,value)})
  }
  const deliveryOf = (client, wanted) => new Promise((resolve,reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error("Missing delivery")) }, 20000)
    const stop = client.matches.watch(matchId, stream => {
      if (!wanted(stream)) return
      clearTimeout(timer); queueMicrotask(() => stop()); resolve(stream)
    }, () => {})
  })
  const interruptedMove = [
    async (seq, seat, moveData) => {
      t.diagnostic("The hub records a move and its answer is lost")
      let lose = true
      const client = await connect(accounts[seat], async request => {
        const answer = await relay(request)
        if (request.method === "POST" && lose) { lose = false; throw new Error("connection reset") }
        return answer
      }, device())
      await assert.rejects(client.matches.submit({matchId,seq,seat,moveData}), {code:"undelivered"})
      assert.equal((await recorded()).length, seq + 1)
      const stream = await deliveryOf(client, stream => stream.events.length === seq + 1)
      assert.equal(stream.outbox, null)
      assert.equal(prompts, 1)
    },
    async (seq, seat, moveData) => {
      t.diagnostic("A move never reaches the hub and the page reloads")
      const disk = device()
      let offline = false
      let attempts = 0
      const link = async request => {
        if (!offline || request.method !== "POST") return relay(request)
        // A proxy that answers in place of the hub says as little as no answer.
        if (attempts++ % 2) return {status:403,body:"<html>Checking your browser</html>"}
        throw new Error("offline")
      }
      const before = await connect(accounts[seat], link, disk)
      offline = true
      await assert.rejects(before.matches.submit({matchId,seq,seat,moveData}), {code:"undelivered"})
      await assert.rejects(before.matches.submit({matchId,seq,seat,moveData:"0x08"}), {code:"signed"})
      await assert.rejects(before.matches.submit({matchId,seq,seat,moveData}), {code:"undelivered"})
      assert.equal((await recorded()).length, seq)
      const other = await connect(accounts[1 - seat], link, disk)
      assert.equal((await deliveryOf(other, () => true)).outbox, null)
      assert.equal(disk.read(matchId)?.data, moveData, "another account in this browser must not erase the saved move")
      const after = await connect(accounts[seat], link, disk)
      const waiting = await deliveryOf(after, () => true)
      assert.deepEqual(waiting.outbox, {seq,seat,moveData,saved:true})
      offline = false
      const sent = await deliveryOf(after, stream => stream.events.length === seq + 1)
      assert.equal(sent.events[seq].moveData, moveData)
      assert.equal(sent.outbox, null)
      assert.equal(disk.read(matchId), null)
      assert.equal(prompts, 2)
    },
    async (seq, seat, moveData) => {
      t.diagnostic("Two devices of one player sign different moves for one turn")
      let offline = true
      const laptop = await connect(accounts[seat], async request => {
        if (offline && request.method === "POST") throw new Error("offline")
        return relay(request)
      }, device())
      await assert.rejects(laptop.matches.submit({matchId,seq,seat,moveData:"0x08"}), {code:"undelivered"})
      await p1.matches.submit({matchId,seq,seat,moveData})
      offline = false
      const stream = await deliveryOf(laptop, stream => stream.events.length === seq + 1)
      assert.equal(stream.events[seq].moveData, moveData)
      assert.equal(stream.outbox, null)
      assert.equal(prompts, 4)
    },
    null,
    async (seq, seat, moveData) => {
      t.diagnostic("A hub that is behind after a reload, then a refusal when the move is sent again")
      const disk = device(), asked = prompts
      let broken = false
      const breakable = Layer.effect(GameRuntime, Effect.map(GameRuntime, runtime => GameRuntime.of({
        run: (...call) => broken ? Effect.fail(new InvalidGameCall({method:"step",reason:"unavailable"})) : runtime.run(...call)
      }))).pipe(Layer.provide(gameLayer))
      const before = await connect(accounts[seat], async request => {
        if (request.method === "POST") throw new Error("offline")
        return relay(request)
      }, disk, Layer.merge(FetchHttpClient.layer, breakable))
      await assert.rejects(before.matches.submit({matchId,seq,seat,moveData:"0x08"}), {code:"undelivered"})
      // An interpreter that fails says nothing about the move.
      broken = true
      await assert.rejects(before.matches.submit({matchId,seq,seat,moveData:"0x08"}), {code:"runtime"})
      assert.equal(disk.read(matchId)?.data, "0x08")
      before.dispose()
      // After the reload the hub answers from an old copy. The move must not be forgotten or replaced.
      const behind = await connect(accounts[seat], async request => {
        assert.equal(request.method, "GET", "nothing is sent to a hub that is behind")
        const answer = await relay(request), log = JSON.parse(answer.body)
        return {...answer,body:JSON.stringify({...log,events:log.events.slice(0,-2)})}
      }, disk)
      assert.equal((await deliveryOf(behind, () => true)).outbox, null)
      await assert.rejects(behind.matches.submit({matchId,seq:seq-2,seat,moveData:"0x05"}), {code:"behind"})
      assert.equal(disk.read(matchId).data, "0x08")
      let refuse = true, signedMove, offline = false
      const link = request => { if (offline && request.method === "POST") throw new Error("offline"); return relay(request) }
      const after = await connect(accounts[seat], async request => {
        if (request.method === "POST" && refuse) { refuse = false; return {status:422,body:JSON.stringify({code:"move",message:"Move rejected."})} }
        return relay(request)
      }, disk)
      const told = await deliveryOf(after, stream => stream.refused)
      assert.deepEqual([told.refused,told.outbox], [{seq,seat,moveData:"0x08",reason:"Move rejected."},null])
      assert.equal(disk.read(matchId), null)
      assert.equal(prompts, asked + 1)
      // Another device takes the turn while this page is closed. The player hears about it after the reload.
      for (const heard of ["the hub answers 409", "the log already has the winner"]) {
        const page = await connect(accounts[seat], link, disk)
        if (heard === "the hub answers 409") {
          offline = true
          await assert.rejects(page.matches.submit({matchId,seq,seat,moveData:"0x08"}), {code:"undelivered"})
          offline = false
          signedMove = disk.read(matchId)
          const elsewhere = await connect(accounts[seat])
          let reads = 0
          const racing = await connect(accounts[seat], async request => {
            const answer = await relay(request)
            // The other device's move lands between this page's read and its send.
            if (request.method === "GET" && ++reads === 1) await elsewhere.matches.submit({matchId,seq,seat,moveData})
            return answer
          }, disk)
          assert.deepEqual((await deliveryOf(racing, stream => stream.refused)).refused?.moveData, "0x08", heard)
        } else {
          disk.save(matchId, signedMove)
          assert.deepEqual((await deliveryOf(page, stream => stream.refused)).refused?.moveData, "0x08", heard)
        }
        assert.equal(disk.read(matchId), null)
      }
    }
  ]
  for (const [seq, move] of [0,3,1,4,2].entries()) {
    const seat = seq % 2
    if (seq === 3) {
      const draft = await invoke("match/prepare",{game,matchId,seat,move:"0x04"})
      const signature = await call("eth_signTypedData_v4",[accounts[1],JSON.stringify(draft.typedData)])
      const input = {game,matchId,event:{...draft.move,signature}}
      const early = {...input.event,turn:input.event.turn+1}
      assert.equal((await relay({method:"POST",path:`/matches/${matchId}/events`,body:JSON.stringify(early)})).status,409,"a hub that is behind does not refuse a move")
      // The relay is down for the first attempt. The same signed move goes through once it is back.
      outage = true
      await assert.rejects(invoke("match/submit",input))
      outage = false
      assert.equal(await invoke("match/submit",input),"Recorded.")
      assert.equal(await invoke("match/submit",input),"Recorded.")
      // One refused post and one accepted post: the last call answered from the journal.
      assert.equal(posts,2)
      continue
    }
    if (interruptedMove[seq]) await interruptedMove[seq](seq, seat, "0x0" + move)
    else await [p1,p2][seat].matches.submit({matchId,seq,seat,moveData:"0x0"+move})
  }
  // The module refuses an illegal move in every host: the game is over, and cell 0 is taken.
  await assert.rejects(p2.matches.submit({matchId,seq:5,seat:1,moveData:"0x05"}))
  const stored = await Effect.runPromise(store.load(matchId))
  const last = stored.events.at(-1)
  assert.equal(last.result,1)
  assert.equal(last.turn,5)
  // The stored state is the module's own output, in the same format the board renders.
  assert.equal(last.state,"0x010101020200000000")
  t.diagnostic('Replaying signed moves through the Cloudflare Worker and its SQLite Durable Object')
  const worker = await startWorker(t,config)
  assert.deepEqual(await (await fetch(new URL("network",worker))).json(),config)
  const endpoint = new URL("matches/" + matchId, worker)
  for (const {head,state,...event} of stored.events) {
    const response = await fetch(endpoint.href + "/events", {method:"POST", body:JSON.stringify(event)})
    const body = await response.text()
    assert.equal(response.status,200,body)
    assert.equal(JSON.parse(body).status,"appended")
  }
  const replayed = await (await fetch(endpoint)).json()
  assert.deepEqual(replayed.events.map(e => e.stateHash), stored.events.map(e => e.stateHash))
  // A missed poll must not suppress the unchanged stream after recovery.
  let interrupted = false
  const recovery = await connect(accounts[0], request => {
    if (interrupted) {
      interrupted = false
      throw new Error("offline for one poll")
    }
    return relay(request)
  })
  await new Promise((resolve,reject) => {
    const seen = []
    const timer = setTimeout(() => { stop(); reject(new Error("Missing recovery stream")) }, 20000)
    const stop = recovery.matches.watch(matchId, recovered => {
      seen.push(recovered.events.length)
      if (seen.length === 1) { interrupted = true; return }
      stop()
      clearTimeout(timer)
      try { assert.deepEqual(seen,[5,"offline",5]); resolve() } catch(e) { reject(e) }
    }, error => {
      if (String(error).includes("offline for one poll")) { seen.push("offline"); return }
      stop()
      clearTimeout(timer)
      reject(error)
    })
  })
  t.diagnostic('Settling fees')
  const {frame} = await invoke("match/observe",{game,matchId})
  assert.equal(frame.head,last.head)
  const {data,from} = await invoke("match/settlement",{game,matchId})
  assert.equal(from,hub.toLowerCase())

  // No rule runs on-chain, so a TrustMeBro result is the hub's word and nobody else's.
  // The loser forges a terminal claim in which seat 1 won.
  const forgedState = "0x020202010100000000"
  const forged = await encode("settle",[lobbyGame,[await keccak("0x01"),5n,await keccak(forgedState),2],forgedState,"0x"])
  assert.equal(await refused({from:accounts[1],to:config.lobby,data:forged}),true)
  // Even the true claim is refused from a seat: only the hub may send it.
  assert.equal(await refused({from:accounts[0],to:config.lobby,data}),true)
  assert.equal(await refused({from:accounts[3],to:config.lobby,data}),true)
  assert.equal(BigInt(fieldOf(await lobbyRead(config.lobby,"getGame",[lobbyGame]),"status")),2n)
  assert.equal(await lobbyRead(config.lobby,"credits",[payout]),0n)

  await send({from:hub,to:config.lobby,data})
  assert.equal(BigInt(fieldOf(await lobbyRead(config.lobby,"getGame",[lobbyGame]),"status")),3n)
  assert.equal(await refused({from:hub,to:config.lobby,data}),true)
  const credit = await lobbyRead(config.lobby,"credits",[payout])
  assert.equal(credit,10n)
  assert.equal(await lobbyRead(config.lobby,"credits",[hub]),0n)
  const beforeRecipient = BigInt(await call("eth_getBalance",[payout,"latest"]))
  await send({from:accounts[7],to:config.lobby,data:await encode("withdrawServiceFees",[])})
  assert.equal(BigInt(await call("eth_getBalance",[payout,"latest"])),beforeRecipient+10n)
  assert.equal(await call("eth_getBalance",[config.lobby,"latest"]),"0x0")

  // A user-created game is identified by its module bytes, even when the renderer and the
  // deployment have no entry for it. Its publication, lobby, relay and scoped agent use the
  // same protocol as the built-ins.
  t.diagnostic('Publishing a user game')
  const artifact = await agent.call("game/rules",{game})
  assert.equal(artifact.runtime, games.lines.runtime)
  const custom = await agent.call("games/create",{name:"Lines variant",description:"Same moves, distinct module.",runtime:variant(artifact.runtime,"78")})
  assert.notEqual(custom, game)
  const scoped = await openHost(directory,custom)
  t.after(()=>scoped.close())
  await assert.rejects(scoped.call("match/observe",{game,matchId}))
  const init = await scoped.call("game/deployment",{game:custom})
  const rules = await deploy(init.data)
  assert.equal(hexOf(await published(rules,"wasm")), variant(artifact.runtime,"78"))
  assert.equal(await keccak(hexOf(await published(rules,"wasm"))), custom)
  // A table cannot be created for one game on another game's publication.
  await assert.rejects(scoped.call("match/create",{game:custom,rules:config.rules.lines,proof:0}))
  const unsigned = await scoped.call("match/create",{game:custom,rules,proof:0})
  await send({from:accounts[0],to:unsigned.to,data:unsigned.data,value:unsigned.value})
  await call("anvil_mine",["0x6"])
  const configView = await Effect.runPromise(parseConfig(config))
  const discovery = publicGames(configView)
  const discoveryHost = ManagedRuntime.make(chainLayer(configView, platform))
  t.after(() => discoveryHost.dispose())
  assert.deepEqual((await discoveryHost.runPromise(discovery.list())).map(item => item.id), [custom])
  const remoteGame = await discoveryHost.runPromise(discovery.artifact(custom))
  assert.equal(remoteGame.runtime, variant(artifact.runtime, "78"))
  const otherDirectory = await mkdtemp(join(tmpdir(), "arcade-peer-agent-"))
  const peerAgent = await openHost(otherDirectory, custom)
  t.after(async () => { await peerAgent.close(); await rm(otherDirectory, {force:true,recursive:true}) })
  assert.equal((await peerAgent.call("game/rules",{game:custom})).runtime, remoteGame.runtime)
  assert.deepEqual((await peerAgent.call("games/list",{})).map(item => item.id), [custom])
  const [table] = await scoped.call("match/tables",{game:custom})
  assert.equal(table.status,"open")
  // It plays like Lines, but it is not the Lines module, so no built-in board is offered for it.
  assert.deepEqual(await p2.lobbies.list(),[])
  await assert.rejects(p2.lobbies.quote({kind:"join-lobby",lobbyId:table.matchId}), /play page/)
  const joined = await scoped.call("match/join",{game:custom,matchId:table.matchId})
  await send({from:accounts[1],to:joined.to,data:joined.data,value:joined.value})
  await call("anvil_mine",["0x6"])
  const draft = await scoped.call("match/prepare",{game:custom,matchId:table.matchId,seat:0,move:"0x03"})
  const signature = await call("eth_signTypedData_v4",[accounts[0],JSON.stringify(draft.typedData)])
  assert.equal(await scoped.call("match/submit",{game:custom,matchId:table.matchId,event:{...draft.move,signature}}),"Recorded.")
  assert.equal((await scoped.call("match/observe",{game:custom,matchId:table.matchId})).frame.turn,1)
  t.diagnostic("An authored table keeps a signed move while the hub is away")
  const parsed = await Effect.runPromise(parseConfig(config))
  const id = table.matchId
  /** One player's wallet. `opened` runs while it shows a move. `signer`, when set, signs in the account's place. */
  const walletOf = account => {
    const wallet = {opened: async () => {}}
    wallet.runtime = ManagedRuntime.make(Layer.mergeAll(chainLayer(parsed,platform), CustomTransport({
      request: async ({method,params}) => {
        if (method === "eth_accounts") return [account]
        if (method === "eth_signTypedData_v4") { prompts++; await wallet.opened(); return call(method,[wallet.signer ?? params[0],params[1]]) }
        return call(method,params)
      }
    })))
    t.after(() => wallet.runtime.dispose())
    return wallet
  }
  const [hostWallet, guestWallet] = [walletOf(accounts[0]), walletOf(accounts[1])]
  /** One browser tab. `hub.answer` and `hub.log`, when set, answer a sent move and a read instead of the hub. */
  const tab = (wallet, account, disk, hub = {}) => {
    const page = liveTables(parsed, request => (request.method === "POST" ? hub.answer : hub.log)?.(request) ?? relay(request), disk)
    return {
      hub,
      play: (move, known) => wallet.runtime.runPromise(page.play(custom,id,account,move,known)),
      read: (viewer = account) => wallet.runtime.runPromise(page.table(custom,id,viewer))
    }
  }
  const away = async () => { throw new Error("offline") }
  const blocked = async () => ({status:403,body:"<html>Checking your browser</html>"})
  const shown = ({view}) => [view.turn,view.waiting,view.lost]
  {
    const disk = device(), asked = prompts
    const phone = tab(guestWallet,accounts[1],disk,{answer:away})
    const sent = await phone.play("0x04")
    assert.deepEqual(shown(sent),[1,"0x04",""])
    assert.equal(sent.view.phase,"playing")
    assert.equal(sent.transcript.count,1,"a waiting move is not part of the confirmed history")
    await assert.rejects(phone.play("0x05"), {code:"signed"})
    phone.hub.answer = blocked
    assert.deepEqual(shown(await phone.play("0x04")),[1,"0x04",""],"a proxy's answer says nothing about the move")
    // The page reloads without a connection: the board comes from what the device saved.
    const offline = await guestWallet.runtime.runPromise(offlineTable(custom,id,sent.transcript,disk.read(id)))
    assert.deepEqual([offline.phase,offline.seat,offline.turn,offline.waiting],["offline",1,1,"0x04"])
    const forged = {...disk.read(id),data:"0x05"}
    const unproven = await guestWallet.runtime.runPromise(offlineTable(custom,id,sent.transcript,forged))
    assert.deepEqual([unproven.seat,unproven.waiting],[-1,""],"a damaged save claims no seat")
    // Another page of this browser sends it. It needs no wallet and no second signature.
    const reloaded = tab(guestWallet,accounts[1],disk)
    const arrived = await reloaded.read(null)
    assert.deepEqual(shown(arrived),[2,"",""])
    assert.deepEqual([arrived.transcript.count,arrived.transcript.archive.events[1].moveData],[2,"0x04"])
    assert.deepEqual((await reloaded.read()).transcript,arrived.transcript,"the history built here equals the hub's")
    assert.equal(prompts,asked+1)
    assert.equal(disk.read(id),null)
  }
  t.diagnostic("Two tabs of an authored table sign one turn at once")
  {
    const disk = device()
    const first = tab(hostWallet,accounts[0],disk,{answer:away}), second = tab(hostWallet,accounts[0],disk)
    hostWallet.opened = async () => { hostWallet.opened = async () => {}; await first.play("0x00") }
    await assert.rejects(second.play("0x05"), {code:"signed"})
    assert.equal(disk.read(id).data,"0x00","the first signature stands")
    assert.deepEqual(shown(await second.read()),[3,"",""])
  }
  t.diagnostic("Two devices sign different moves for one authored turn")
  {
    const disk = device()
    const phone = tab(guestWallet,accounts[1],disk,{answer:away}), laptop = tab(guestWallet,accounts[1],device())
    await phone.play("0x05")
    assert.deepEqual(shown(await laptop.play("0x01")),[4,"",""])
    phone.hub.answer = undefined
    assert.deepEqual(shown(await phone.read()),[4,"","Another device played this turn first: 0x01. Your move was not used: 0x05."])
    assert.deepEqual(shown(await phone.read()),[4,"",""],"the reason is given once")
    assert.equal(disk.read(id),null)
  }
  t.diagnostic("The hub refuses an authored move, or records it and its answer is lost")
  {
    const disk = device()
    const phone = tab(hostWallet,accounts[0],disk,{answer:async () => ({status:422,body:JSON.stringify({code:"move",message:"Move rejected."})})})
    assert.deepEqual(shown(await phone.play("0x02")),[4,"","Your move was not used: 0x02. The game hub refused the move (422)."])
    assert.equal(disk.read(id),null)
    phone.hub.answer = async request => { await relay(request); throw new Error("connection reset") }
    assert.deepEqual(shown(await phone.play("0x02")),[4,"0x02",""])
    phone.hub.answer = () => assert.fail("a recorded move is not sent again")
    assert.deepEqual(shown(await phone.read()),[5,"",""])
    assert.equal(disk.read(id),null)
    const {view,transcript} = await phone.read()
    await assert.rejects(hostWallet.runtime.runPromise(previewMove(transcript,view.state,1,"0x02")),"a taken cell")
    await assert.rejects(hostWallet.runtime.runPromise(previewMove(transcript,view.state,1,"6")),{code:"move"})
    assert.equal(await hostWallet.runtime.runPromise(previewMove(transcript,view.state,1,"0x08")),"","this game draws no board")
  }
  t.diagnostic("Another account's signature, a hub that is behind and answers that decide nothing")
  {
    const disk = device()
    const phone = tab(guestWallet,accounts[1],disk,{answer:() => assert.fail("nothing to send")})
    guestWallet.signer = accounts[4]
    await assert.rejects(phone.play("0x08"), {code:"signer"})
    guestWallet.signer = undefined
    assert.equal(disk.read(id),null,"a move its seat did not sign is never saved")

    const asked = prompts
    phone.hub.answer = away
    assert.deepEqual(shown(await phone.play("0x08")),[5,"0x08",""])
    // The hub answers from an older copy of its log, first one move behind and then two.
    const behind = missing => async request => {
      const answer = await relay(request), log = JSON.parse(answer.body)
      return {...answer,body:JSON.stringify({...log,events:log.events.slice(0,-missing)})}
    }
    phone.hub.log = behind(1)
    assert.deepEqual(shown(await phone.read()),[4,"",""])
    phone.hub.log = behind(2)
    await assert.rejects(phone.play("0x05"), {code:"behind"})
    assert.equal(disk.read(id).data,"0x08","the later move stays saved")
    // With nothing saved, only the count of moves this device has verified shows that the hub is behind.
    const laptop = tab(guestWallet,accounts[1],device(),{log:behind(2),answer:() => assert.fail("nothing to send")})
    await assert.rejects(laptop.play("0x05",5), {code:"behind"})
    phone.hub.log = undefined

    // Something in front of the hub answers the post, or the read that comes before it.
    for (const answer of [
      {status:200,body:"<html>Sign in to this network</html>"}, {status:400,body:"<html>Bad request</html>"},
      {status:422,body:JSON.stringify({code:"rules",message:"The publication could not be read."})}
    ]) {
      phone.hub.answer = async () => answer
      assert.deepEqual(shown(await phone.read()),[5,"0x08",""],answer.body)
    }
    let reads = 0
    phone.hub.answer = () => assert.fail("the read before the post failed")
    phone.hub.log = async request => reads++ ? {status:400,body:JSON.stringify({code:"event",message:"Malformed."})} : relay(request)
    assert.deepEqual(shown(await phone.read()),[5,"0x08",""])
    // A poll in another tab sends the move after this tab read the log and before it ends.
    const poll = tab(guestWallet,accounts[1],disk)
    phone.hub.log = async request => { phone.hub.log = undefined; const old = await relay(request); await poll.read(); return old }
    const crossed = await phone.read()
    assert.ok(crossed.view.turn === 6 || crossed.view.waiting === "0x08","the board never loses the move")
    assert.deepEqual(shown(await phone.read()),[6,"",""])
    assert.equal(prompts,asked+1)

    // A saved move that nobody signed is dropped, and the player hears of it.
    const last = (await phone.read()).transcript.archive.events.at(-1)
    disk.save(id,{turn:7,previous:(await phone.read()).transcript.head,seat:0,data:"0x05",stateHash:"0x"+"00".repeat(32),result:0,signature:last.signature})
    assert.match((await phone.read()).view.lost,/^Your move was not used: 0x05\./)
    assert.equal(disk.read(id),null)
  }
  assert.deepEqual(await p1.seats(),[])
  assert.deepEqual((await p1.lobbies.recover([])).authored,[
    {matchId:table.matchId,gameId:custom,seat:0,refundable:false}
  ])

  // A publication whose initial state hash its module does not reproduce. The lobby cannot
  // tell, because it runs nothing. Every client can, and refuses before any fee is paid.
  t.diagnostic('Refusing a broken publication')
  const brokenRuntime = variant(artifact.runtime,"79")
  const broken = await agent.call("games/create",{name:"Broken publication",description:"Wrong initial state hash.",runtime:brokenRuntime})
  const lying = await chain.runPromise(publishGame(brokenRuntime,"0xdead"))
  const bad = await deploy(lying.data)
  assert.equal(await keccak(hexOf(await published(bad,"wasm"))), broken)
  await assert.rejects(agent.call("match/create",{game:broken,rules:bad,proof:0}))
  // Someone creates the table anyway, straight on the contract.
  await send({from:accounts[0],to:config.lobby,value:"0x5",data:await encode("create",[bad,noSettings,0,0])})
  await call("anvil_mine",["0x6"])
  const brokenGame = BigInt(await lobbyRead(config.lobby,"gameCount"))
  const brokenMatch = "8453:" + config.lobby.toLowerCase() + ":" + brokenGame
  assert.equal(hexOf(fieldOf(await lobbyRead(config.lobby,"getGame",[brokenGame]),"rulesCodeHash")), broken)
  await assert.rejects(agent.call("match/join",{game:broken,matchId:brokenMatch}))
  await assert.rejects(p2.lobbies.quote({kind:"join-lobby",lobbyId:brokenMatch}))
  assert.equal(BigInt(fieldOf(await lobbyRead(config.lobby,"getGame",[brokenGame]),"status")),1n)
  // The creator's fee is still refundable.
  await send({from:accounts[0],to:config.lobby,data:await encode("refundUnfilled",[brokenGame])})
  assert.equal(await lobbyRead(config.lobby,"credits",[accounts[0]]),5n)
  t.diagnostic("Recovering multiple seats and withdrawing refunds")
  const owner = await connect(accounts[4]), guest = await connect(accounts[5])
  const createSeat = async game => owner.lobbies.create({game,quoteId:(await owner.lobbies.quote({kind:"create-lobby",game})).quoteId},()=>{})
  const a = await createSeat("lines"), b = await createSeat("takeaway")
  t.diagnostic("Checking two confirmed seat grants")
  assert.deepEqual((await owner.lobbies.recover([])).seats.map(s=>s.matchId),[a.matchId,b.matchId])
  assert.equal((await owner.lobbies.recover([])).seats.every(s=>s.refundable),true)
  await assert.rejects(guest.lobbies.refund(a.matchId))
  t.diagnostic("Refunding the unfilled table")
  await owner.lobbies.refund(a.matchId)
  assert.equal((await owner.lobbies.recover([])).credit.amount,"5")
  t.diagnostic("Opening the second paid table")
  await guest.lobbies.join({lobbyId:b.matchId,quoteId:(await guest.lobbies.quote({kind:"join-lobby",lobbyId:b.matchId})).quoteId},()=>{})
  assert.equal((await owner.lobbies.recover([])).seats[0].refundable,false)
  await assert.rejects(owner.lobbies.refund(b.matchId))
  t.diagnostic("Advancing beyond the settlement deadline")
  await call("evm_increaseTime",[4000])
  await call("anvil_mine",["0x7"])
  assert.equal((await guest.lobbies.recover([])).seats[0].refundable,true)
  t.diagnostic("Refunding both seats on the expired table")
  await guest.lobbies.refund(b.matchId)
  t.diagnostic("Reading the owner’s confirmed credit after expiry")
  assert.equal((await owner.lobbies.recover([])).credit.amount,"10")
  t.diagnostic("Withdrawing the owner’s credit")
  await owner.lobbies.withdraw()
  assert.equal((await owner.lobbies.recover([])).credit,null)
  t.diagnostic("Reading the other wallet after withdrawal")
  assert.equal((await guest.lobbies.recover([])).credit.amount,"5")
  if (process.env.ARCADE_BROWSER_SEATS === "1") {
    t.diagnostic("Recovering paid seats in Chromium across a pending charge and reload")
    const { verifyPaidSeats, verifyAuthoredMatch } = await import("./browser/paid-seats.mjs")
    await verifyPaidSeats({config,call,account:accounts[6],peerAccount:accounts[9]})
    await verifyAuthoredMatch({config,call,accounts:[accounts[7],accounts[8]],game:custom,
      authorData:directory,relay:process.env.ARCADE_RELAY_URL})
  }
})
