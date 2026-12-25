// Plays the project's own checked Takeaway example ([3,3,3,3,1], from test/games.test.mjs)
// through runtime/host.mjs and the committed WASM. Needs Node 22 and no npm install.
//   node experiments/videos/tevm-games/examples/play.mjs [--json]
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { loadRuntime, ops } from "../../../../runtime/host.mjs"

const root = new URL("../../../../", import.meta.url)
const run = await loadRuntime(await readFile(new URL("runtime/wasmi.wasm", root)))
const games = JSON.parse(await readFile(new URL("generated/games.json", root), "utf8"))
const game = Buffer.from(games.takeaway.runtime.slice(2), "hex")
const none = new Uint8Array(0)
const hex = bytes => "0x" + Buffer.from(bytes).toString("hex")

let state = run(game, ops.initial, none, 0, none).output
const trace = { moduleBytes: game.length, initial: hex(state), refused: [], moves: [] }
for (const [label, seat, take] of [["take 4", 0, 4], ["seat 1 moves first", 1, 3]]) {
  const answer = run(game, ops.step, state, seat, Uint8Array.of(take))
  assert.deepEqual(answer, { ok: false, reason: "rejected" })
  trace.refused.push({ label, seat, take, reason: answer.reason })
}
for (const [turn, take] of [3, 3, 3, 3, 1].entries()) {
  const seat = turn % 2
  const answer = run(game, ops.step, state, seat, Uint8Array.of(take))
  assert.equal(answer.ok, true)
  state = answer.output
  const result = run(game, ops.result, state, 0, none).output[0]
  trace.moves.push({ seat, take, state: hex(state), left: state[0], result })
}
assert.equal(hex(state), "0x0001")
assert.equal(trace.moves.at(-1).result, 1)

if (process.argv.includes("--json")) console.log(JSON.stringify(trace, null, 2))
else {
  console.log("start         state " + trace.initial)
  for (const r of trace.refused) console.log(`${r.label.padEnd(19)} -> ${r.reason}`)
  for (const m of trace.moves) console.log(`seat ${m.seat} takes ${m.take}  state ${m.state}  left ${String(m.left).padStart(2)}  result ${m.result}`)
  console.log("PASS final state 0x0001, result 1: seat 0 wins")
}
