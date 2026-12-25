import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { AbiCodec } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { nodeGameLayer } from "../agent/runtime.mjs"
import { connectNetwork } from "../network/client.vibe"
import { untilConnected } from "../src/reconnect.ts"
import lobbyAbi from "../generated/lobby.json" with { type: "json" }
import wasmGameAbi from "../generated/wasm-game.json" with { type: "json" }
import games from "../generated/games.json" with { type: "json" }

const until = async (check, what) => {
  const deadline = Date.now() + 15000
  while (!check()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for " + what)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test("a connection that failed is tried again after a pause or on `online`, until it succeeds or the table is left", async () => {
  const page = new EventTarget(), errors = []
  let attempts = 0, up = false
  const connect = async () => { attempts++; if (!up) throw new Error("down " + attempts) }
  const stop = untilConnected(connect, error => errors.push(error.message), page, 20)
  await until(() => attempts === 3, "retries by the timer")
  stop()

  attempts = 0; errors.length = 0
  const leave = untilConnected(connect, error => errors.push(error.message), page, 60_000)
  await until(() => errors.length === 1, "the first failure")
  up = true
  page.dispatchEvent(new Event("online"))
  await until(() => attempts === 2, "the retry on `online`")
  await new Promise(resolve => setTimeout(resolve, 20))
  page.dispatchEvent(new Event("online"))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(attempts, 2, "a live connection is not opened again")
  assert.deepEqual(errors, ["down 1"])
  leave()

  attempts = 0; up = false
  const left = untilConnected(connect, () => {}, page, 20)
  await until(() => attempts === 1, "one attempt")
  left()
  page.dispatchEvent(new Event("online"))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(attempts, 1, "leaving the table stops every retry")
})

test("a live table drops the interruption alert when a stream arrives after it, and keeps other errors", async () => {
  // Node cannot strip the types of the store's constructor, so Vite compiles it as it does for the app.
  const { output: [{ code }] } = (await build({
    configFile: false, logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: fileURLToPath(new URL("../src/state/store.ts", import.meta.url)), formats: ["es"], fileName: "store" } }
  }))[0]
  const { ArcadeStore } = await import("data:text/javascript," + encodeURIComponent(code))
  let deliver, interrupt, refuseMove
  const step = state => "0x" + (Number.parseInt(state.slice(2, 4), 16) - 1).toString(16).padStart(2, "0") + (state.endsWith("00") ? "01" : "00")
  const offline = async () => { throw new Error("offline") }
  const store = new ArcadeStore({
    engine: { initial: async () => "0x0d00", step: async (_, state) => ({ ok: true, state: step(state) }), result: async () => 0 },
    matches: {
      watch: (_, stream, error) => { deliver = stream; interrupt = error; return () => {} },
      submit: () => new Promise((_, reject) => { refuseMove = reject })
    },
    lobbies: { list: offline }, agent: { endpoint: async () => null }, catalog: { list: offline }
  }, {
    readStorage: key => key === "arcade.seat" ? JSON.stringify({ matchId: "m", game: "takeaway", seat: 0 }) : null,
    writeStorage() {}, applyTheme() {}, copyText: async () => {}
  })
  await store.start().catch(() => {})
  const table = () => store.snapshot().table
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  const stream = { matchId: "m", opponentSeated: true, events: [] }

  // The cached stream is delivered before the connection fails, so it must not hide the failure.
  deliver(stream)
  interrupt(new Error("Base lobbies are offline."))
  await settle()
  assert.equal(table().phase, "playing")
  assert.match(table().error, /interrupted: Base lobbies are offline/)
  deliver(stream)
  await settle()
  assert.equal(table().error, null)

  // A refused move is news about the move, not about the connection.
  const move = store.playMove(1)
  await settle()
  refuseMove(new Error("declined"))
  await move
  deliver(stream)
  await settle()
  assert.match(table().error, /not confirmed: declined/)
})

test("a watched match is delivered again after a failed read, even without a new move", { timeout: 60000 }, async t => {
  const abi = effect => Effect.runPromise(effect.pipe(Effect.provide(VoltaireAbiCodecLive)))
  const selector = (from, name, args = []) => abi(AbiCodec.use(codec => codec.encodeFunctionData(from, name, args)))
  const keccak = bytes => abi(AbiCodec.use(codec => codec.keccak256(bytes)))
  const word = value => BigInt(value).toString(16).padStart(64, "0")
  const bytes = hex => "0x" + word(32) + word((hex.length - 2) / 2) + hex.slice(2).padEnd(Math.ceil((hex.length - 2) / 64) * 64, "0")
  const address = digit => "0x" + digit.repeat(40)
  const rules = { lines: address("2"), takeaway: address("3") }
  const initial = { lines: "0x" + "00".repeat(9), takeaway: "0x0d00" }
  // Contract reads by address and call data. The lobby exists and has no games yet.
  const reads = new Map([[address("1") + await selector(lobbyAbi, "deployChainId"), "0x" + word(8453)]])
  for (const kind of ["lines", "takeaway"]) {
    reads.set(rules[kind] + await selector(wasmGameAbi, "wasm"), bytes(games[kind].runtime))
    reads.set(rules[kind] + await selector(wasmGameAbi, "initialStateHash"), await keccak(initial[kind]))
  }
  const block = { number: "0x10", hash: "0x" + "ab".repeat(32), parentHash: "0x" + "cd".repeat(32), timestamp: "0x1", transactions: [] }
  const answers = {
    eth_chainId: () => "0x2105", eth_getCode: () => "0x00", eth_getLogs: () => [], eth_blockNumber: () => "0x10",
    eth_getBlockByNumber: () => block, eth_call: ([{ to, data, input }]) => reads.get(to.toLowerCase() + (data ?? input))
  }
  let down = false
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    if (down) { res.writeHead(503); return res.end() }
    const answer = ({ id, method, params }) => ({ jsonrpc: "2.0", id, result: answers[method](params) })
    const request = JSON.parse(body)
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify(Array.isArray(request) ? request.map(answer) : answer(request)))
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })

  const client = await connectNetwork({
    config: { rpc: "http://127.0.0.1:" + server.address().port, lobby: address("1"), firstBlock: 0, rules },
    wallet: { request: async ({ method }) => { assert.equal(method, "eth_accounts"); return [address("4")] } },
    platform: Layer.merge(FetchHttpClient.layer, nodeGameLayer),
    relay: async () => { throw new Error("No match is open, so nothing is relayed.") }, interactive: false
  })
  t.after(() => client.dispose())
  const deliveries = [], errors = []
  const stop = client.matches.watch("8453:" + address("1") + ":1", stream => deliveries.push(stream), error => errors.push(error))
  t.after(stop)
  await until(() => deliveries.length === 1, "the first delivery")
  down = true
  await until(() => errors.length === 1, "the interruption")
  down = false
  await until(() => deliveries.length === 2, "the delivery after the interruption")
  assert.deepEqual(deliveries[1], deliveries[0])
})
