// What a player sees while the hub has not decided a move. The port reports; the stream decides.
import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"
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
