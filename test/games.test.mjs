import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { Effect } from "effect"
import * as runtime from "../agent/runtime.mjs"
import { resultOf, stateAfter } from "../channel/Rules.vibe"
import { checkGame, compileGame } from "../scripts/compile-games.mjs"

const artifacts = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url)))
// The game runtime is the only service the rules need: no chain, clock or network.
const host = typeof runtime.nodeGameLayer === "function" ? await runtime.nodeGameLayer() : runtime.nodeGameLayer
const run = effect => Effect.runPromise(Effect.provide(effect, host))

test("generated games are exactly the three Zig modules", () => {
  assert.deepEqual(Object.keys(artifacts).sort(), ["lines", "takeaway", "volley"])
  for (const [name, game] of Object.entries(artifacts)) {
    assert.deepEqual(Object.keys(game), ["runtime"])
    assert.match(game.runtime, /^0x(?:[0-9a-f]{2})+$/)
    checkGame(Buffer.from(game.runtime.slice(2), "hex"), name)
    assert.equal(compileGame(new URL("../games/" + name + ".zig", import.meta.url)), game.runtime,
      name + " is stale: run node scripts/compile-games.mjs")
  }
})

for (const [name, moves, finalState] of [
  ["lines", [0, 3, 1, 4, 2], "0x010101020200000000"],
  ["takeaway", [3, 3, 3, 3, 1], "0x0001"],
  // Seat 0 takes the diagonal 0, 6, 12, 18. Each column names the row of the reply.
  ["volley", [0, 1, 6, 7, 12, 13, 18], "0x0102000000000102000000000102000000000100000000000003"]
]) {
  test(name + " replays the Zig rules in a fresh instance per call", async () => {
    const game = artifacts[name]
    const replay = Effect.gen(function* () {
      let state = yield* stateAfter(game)
      assert.equal(yield* resultOf(game, state), 0)
      const traces = [state]
      for (const [turn, move] of moves.entries()) {
        const data = "0x" + move.toString(16).padStart(2, "0")
        const seat = turn % 2
        const illegal = yield* Effect.flip(stateAfter(game, { state, seat: 1 - seat, data }))
        assert.equal(illegal._tag, "InvalidGameCall")
        state = yield* stateAfter(game, { state, seat, data })
        traces.push(state)
      }
      assert.equal(state, finalState)
      assert.equal(yield* resultOf(game, state), 1)
      const terminalMove = yield* Effect.flip(stateAfter(game, { state, seat: 1, data: "0x01" }))
      assert.equal(terminalMove._tag, "InvalidGameCall")
      return traces
    })
    assert.deepEqual(await run(replay), await run(replay))
  })
}

test("the rules reject malformed states, seats and moves", async () => {
  const refused = async effect => assert.equal((await run(Effect.flip(effect)))._tag, "InvalidGameCall")
  const { lines, takeaway, volley } = artifacts
  assert.equal(await run(stateAfter(lines)), "0x000000000000000000")
  assert.equal(await run(stateAfter(takeaway)), "0x0d00")
  await refused(resultOf(lines, "0x00"))
  await refused(resultOf(lines, "0x030000000000000000"))
  await refused(resultOf(lines, "0x020000000000000000"))
  await refused(stateAfter(lines, { state: "0x000000000000000000", seat: 0, data: "0x09" }))
  await refused(stateAfter(lines, { state: "0x000000000000000000", seat: 0, data: "0x0000" }))
  await refused(stateAfter(lines, { state: "0x010000000000000000", seat: 1, data: "0x00" }))
  await refused(stateAfter(lines, { state: "0x000000000000000000", seat: 2, data: "0x00" }))
  await refused(resultOf(takeaway, "0x0e00"))
  await refused(resultOf(takeaway, "0x0d02"))
  await refused(stateAfter(takeaway, { state: "0x0d00", seat: 0, data: "0x04" }))
  await refused(stateAfter(takeaway, { state: "0x0d00", seat: 0, data: "0x00" }))
  await refused(stateAfter(takeaway, { state: "0x0201", seat: 1, data: "0x03" }))
  const empty = "0x" + "00".repeat(25), after = cells => "0x" + Buffer.from(cells).toString("hex")
  const opened = after([0, 0, 1, ...Array(22).fill(0), 2])
  assert.equal(await run(stateAfter(volley)), empty + "05")
  await refused(resultOf(volley, empty))
  await refused(resultOf(volley, empty + "06"))
  // A row can only be named by a stone.
  await refused(resultOf(volley, empty + "00"))
  await refused(stateAfter(volley, { state: empty + "05", seat: 0, data: "0x19" }))
  await refused(stateAfter(volley, { state: empty + "05", seat: 1, data: "0x00" }))
  // Column 3 names row 3, so the reply must be one of the cells 10 to 14.
  assert.equal(await run(stateAfter(volley, { state: empty + "05", seat: 0, data: "0x02" })), opened)
  await refused(stateAfter(volley, { state: opened, seat: 1, data: "0x09" }))
  await refused(stateAfter(volley, { state: opened, seat: 1, data: "0x0f" }))
  await run(stateAfter(volley, { state: opened, seat: 1, data: "0x0e" }))
  // A full row cannot be named, so the choice is free. A full board belongs to the second player.
  const blocked = after([1, 2, 0, 2, 1, ...Array(20).fill(0), 0])
  assert.equal((await run(stateAfter(volley, { state: blocked, seat: 0, data: "0x02" }))).slice(-2), "02")
  const closing = after([0, 1, 2, 1, 2, ...Array(20).fill(0), 0])
  assert.equal((await run(stateAfter(volley, { state: closing, seat: 0, data: "0x00" }))).slice(-2), "05")
  assert.equal(await run(resultOf(volley, after([1, 1, 2, 2, 1, 2, 2, 1, 1, 2, 1, 1, 2, 2, 1, 2, 2, 1, 1, 2, 1, 1, 2, 2, 1, 5]))), 2)
  assert.equal(await run(resultOf(lines, "0x010201010202020101")), 3)
  assert.equal(await run(resultOf(takeaway, "0x0000")), 2)
})

test("randomized legal playouts preserve game invariants and always terminate", async () => {
  const { lines, takeaway } = artifacts
  let seed = 0x51a7f00d
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }

  // Lines: 24 deterministic playouts verifying monotonic fills, turn alternation, and valid terminal codes.
  const linesOutcomes = new Set()
  for (let gameIdx = 0; gameIdx < 24; gameIdx++) {
    let state = await run(stateAfter(lines))
    let turn = 0
    while (true) {
      const code = await run(resultOf(lines, state))
      if (code !== 0) {
        assert.ok(code === 1 || code === 2 || code === 3, "unexpected Lines result: " + code)
        assert.ok(turn >= 5 && turn <= 9, "Lines terminated at impossible turn: " + turn)
        linesOutcomes.add(code)
        break
      }
      const board = Buffer.from(state.slice(2), "hex")
      const empty = []
      for (let i = 0; i < 9; i++) if (board[i] === 0) empty.push(i)
      assert.equal(9 - empty.length, turn)
      const cell = empty[nextRand() % empty.length]
      const seat = turn % 2
      const next = await run(stateAfter(lines, { state, seat, data: "0x0" + cell.toString(16) }))
      const nextBoard = Buffer.from(next.slice(2), "hex")
      assert.equal(nextBoard[cell], seat + 1)
      state = next
      turn++
    }
  }
  assert.ok(linesOutcomes.has(1) && linesOutcomes.has(2), "expected both seat wins in Lines playouts")

  // Takeaway: 24 deterministic playouts verifying strictly decreasing pile, alternating seats, and exact winner.
  const takeawayWinners = new Set()
  for (let gameIdx = 0; gameIdx < 24; gameIdx++) {
    let state = await run(stateAfter(takeaway))
    let prevRemaining = 13
    let expectedSeat = 0
    while (true) {
      const code = await run(resultOf(takeaway, state))
      const [remaining, nextSeat] = Buffer.from(state.slice(2), "hex")
      assert.equal(nextSeat, expectedSeat)
      if (code !== 0) {
        assert.equal(remaining, 0)
        // Last mover wins: if nextSeat === 1, seat 0 took last piece (code 1); if nextSeat === 0, seat 1 won (code 2).
        assert.equal(code, 2 - nextSeat)
        takeawayWinners.add(code)
        break
      }
      assert.ok(remaining > 0 && remaining <= prevRemaining)
      const maxTake = Math.min(3, remaining)
      const take = (nextRand() % maxTake) + 1
      const next = await run(stateAfter(takeaway, { state, seat: expectedSeat, data: "0x0" + take.toString(16) }))
      const [nextRemaining, seatAfter] = Buffer.from(next.slice(2), "hex")
      assert.equal(nextRemaining, remaining - take)
      assert.equal(seatAfter, 1 - expectedSeat)
      prevRemaining = nextRemaining
      expectedSeat = seatAfter
      state = next
    }
  }
  assert.deepEqual([...takeawayWinners].sort(), [1, 2])
})
