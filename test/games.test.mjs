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

test("generated games are exactly the two Zig modules", () => {
  assert.deepEqual(Object.keys(artifacts).sort(), ["lines", "takeaway"])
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
  ["takeaway", [3, 3, 3, 3, 1], "0x0001"]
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
  const { lines, takeaway } = artifacts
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
  assert.equal(await run(resultOf(lines, "0x010201010202020101")), 3)
  assert.equal(await run(resultOf(takeaway, "0x0000")), 2)
})
