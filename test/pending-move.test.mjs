// What a player sees while the hub has not decided a move. The port reports; the stream decides.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"
import { fetchRelay } from "../network/platform.ts"
import { describe } from "../network/config.vibe"
import { verdictOf } from "../network/wire.vibe"
import { Effect } from "effect"
import { ArcadeStore } from "../src/state/store.ts"

const matchId = "round-1"
const played = (seq, seat, moveData) => ({ seq, seat, moveData, signature: "0x01" })
const failure = code => Object.assign(new Error("The hub did not answer."), { code })

/** Takeaway from seat 0, with the real rule: the pile shrinks and the turn passes. */
async function seated(submit) {
  let deliver
  const store = new ArcadeStore({
    agent: { games: async () => [], endpoint: async () => null },
    lobbies: { list: async () => [] },
    engine: {
      initial: async game => game === "takeaway" ? "0x0d00" : "0x" + "00".repeat(9),
      step: async (_game, state, seat, move) => {
        const [pile, next] = [Number.parseInt(state.slice(2, 4), 16), Number.parseInt(state.slice(4), 16)]
        const take = Number.parseInt(move.slice(2), 16)
        if (seat !== next || take < 1 || take > 3 || take > pile) return { ok: false, reason: "revert" }
        return { ok: true, state: "0x" + [pile - take, 1 - next].map(byte => byte.toString(16).padStart(2, "0")).join("") }
      },
      result: async () => 0
    },
    matches: { watch(_id, stream) { deliver = stream; return () => {} }, submit }
  }, {
    readStorage: key => key === "arcade.seat" ? JSON.stringify({ matchId, game: "takeaway", seat: 0 }) : null,
    applyTheme() {}, writeStorage() {}
  })
  await store.start()
  const emit = async (events, outbox) => { deliver({ matchId, opponentSeated: true, events, outbox }); await flush() }
  await emit([])
  return { store, emit, table: () => store.snapshot().table }
}

test("a move without an answer stays on the board and becomes confirmed", async () => {
  const { store, emit, table } = await seated(async () => { throw failure("undelivered") })
  await store.playMove(2)
  assert.equal(table().remaining, 11)
  assert.deepEqual(table().moves.map(move => move.status), ["pending"])
  assert.equal(table().status, "Your move is signed and saved. Sending it again.")
  assert.equal(table().error, null)
  assert.deepEqual(table().options, [])
  await emit([played(0, 0, "0x02")])
  assert.deepEqual(table().moves.map(move => move.status), ["confirmed"])
  assert.equal(table().error, null)
})

for (const code of ["undelivered", "conflict"]) {
  test(`a move that lost its turn is explained with both moves (${code})`, async () => {
    const { store, emit, table } = await seated(async () => { throw failure(code) })
    await store.playMove(2)
    await emit([played(0, 0, "0x03")])
    assert.equal(table().remaining, 10)
    assert.deepEqual(table().moves.map(move => [move.label, move.status]), [["Took 3", "confirmed"]])
    assert.equal(table().error, "Another device played this turn first: Took 3. Your move was not used: Took 2.")
  })
}

test("a move that lost its turn while its request was open is explained too", async () => {
  const answer = Promise.withResolvers()
  const { store, emit, table } = await seated(() => answer.promise)
  const playing = store.playMove(1)
  await flush()
  await emit([played(0, 0, "0x03"), played(1, 1, "0x01")])
  assert.match(table().error, /first: Took 3\. Your move was not used: Took 1\./)
  answer.reject(failure("conflict"))
  await playing
  assert.match(table().error, /first: Took 3\. Your move was not used: Took 1\./)
})

test("after a reload the saved move is on the board before the hub has it", async () => {
  const { emit, table } = await seated(async () => {})
  await emit([], { seq: 0, seat: 0, moveData: "0x03" })
  assert.equal(table().remaining, 10)
  assert.deepEqual(table().moves.map(move => move.status), ["pending"])
  assert.equal(table().status, "Your move is signed and saved. Sending it again.")
  await emit([played(0, 0, "0x03")])
  assert.deepEqual(table().moves.map(move => move.status), ["confirmed"])
})

test("a saved move for another turn, or an illegal one, never reaches the board", async () => {
  const { emit, table } = await seated(async () => {})
  await emit([], { seq: 4, seat: 0, moveData: "0x03" })
  assert.deepEqual(table().moves, [])
  await emit([], { seq: 0, seat: 0, moveData: "0x09" })
  assert.deepEqual(table().moves, [])
  assert.equal(table().phase, "playing")
})

test("a refused or declined move leaves the board and says why", async () => {
  const { store, table } = await seated(async () => { throw Object.assign(new Error("The request was declined in the wallet."), { code: "declined" }) })
  await store.playMove(2)
  assert.equal(table().remaining, 13)
  assert.deepEqual(table().moves, [])
  assert.equal(table().error, "Your move was not confirmed: The request was declined in the wallet.")
})

test("a hub that accepts the connection and never answers counts as no answer", async (t) => {
  const server = createServer(() => {}).listen(0, "127.0.0.1")
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, "listening")
  const relay = fetchRelay(`http://127.0.0.1:${server.address().port}`, 50)
  await assert.rejects(relay({ method: "GET", path: "/matches/1", body: null }), { name: "TimeoutError" })
})

test("only the hub's own refusal of the move ends it", async () => {
  const verdict = (status, body) => Effect.runPromise(verdictOf({ status, body: typeof body === "string" ? body : JSON.stringify(body) }))
  assert.equal(await verdict(200, { status: "appended" }), "recorded")
  assert.equal(await verdict(200, { status: "duplicate" }), "recorded")
  assert.equal(await verdict(409, { code: "conflict" }), "conflict")
  for (const [status, code] of [[400, "event"], [413, "too-large"], [422, "move"]]) assert.equal(await verdict(status, { code }), "refused")
  for (const [status, body] of [
    [200, "<html>"], [200, {}], [204, ""], [400, "<html>"], [403, "<html>"], [404, { code: "unknown-match" }], [413, "<html>"],
    [422, { code: "opening" }], [422, "null"], [429, ""], [502, { code: "runtime" }], [503, ""]
  ]) assert.equal(await verdict(status, body), "unknown", `${status} ${JSON.stringify(body)}`)
  // A broken interpreter is not a refusal. An illegal move is.
  assert.equal(describe({ _tag: "InvalidGameCall", method: "step", reason: "unavailable" }).code, "runtime")
  assert.equal(describe({ _tag: "InvalidGameCall", method: "step", reason: "revert" }).code, "move")
})
