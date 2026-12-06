// Zig <-> Lean differential fuzzer.
//
// Every vector is one game call. It runs three ways and the three answers must be equal:
//
//   1. the compiled Zig module (generated/games.json) on V8, called export by export, which
//      gives the exact i32 status including the reject code;
//   2. the Lean 4 reference `tevm-games-lean-ref` (verify/lean/TevmGamesSpec), the model the
//      theorems in verify/lean/TevmGamesVerify are about;
//   3. the pinned wasmi runtime (runtime/wasmi.wasm), for the calls a host can make.
//
// Build the oracle first: `cd verify/lean && lake build`. A missing oracle fails the run.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { loadRuntime } from "../runtime/host.mjs"
import { hexToBytes, limits, makePrng } from "./support/wasm-game.mjs"

const SEED = Number.parseInt(process.env.FUZZ_SEED ?? "20260405", 10) >>> 0
const PLAYOUTS = Number.parseInt(process.env.DIFF_PLAYOUTS ?? "400", 10)
const RANDOM = Number.parseInt(process.env.DIFF_RANDOM ?? "6000", 10)
const ORACLE = process.env.LEAN_ORACLE ??
  fileURLToPath(new URL("../verify/lean/.lake/build/bin/tevm-games-lean-ref", import.meta.url))

const artifacts = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url), "utf8"))
const runWasm = await loadRuntime(await readFile(new URL("../runtime/wasmi.wasm", import.meta.url)))
const games = {}
for (const name of ["takeaway", "lines"]) {
  const bytes = hexToBytes(artifacts[name].runtime)
  games[name] = { bytes, module: new WebAssembly.Module(bytes) }
}

const OPS = ["initial", "step", "result"]
const hex = bytes => bytes.length === 0 ? "-" : Buffer.from(bytes).toString("hex")

/** The compiled Zig module on V8: the raw i32 status and the bytes a host would read back. */
function direct(game, operation, stateLen, state, seat, moveLen, move) {
  const exports = new WebAssembly.Instance(games[game].module, {}).exports
  const address = exports.game_buffer()
  const memory = new Uint8Array(exports.memory.buffer)
  memory.set(state, address)
  memory.set(move, address + limits.state)
  let status
  if (operation === "initial") status = exports.game_initial()
  else if (operation === "step") status = exports.game_step(stateLen, seat, moveLen)
  else return { status: exports.game_result(stateLen), output: new Uint8Array(0) }
  return { status, output: status >= 0 ? memory.slice(address, address + status) : new Uint8Array(0) }
}

const vectors = []
function add(game, operation, stateLen, state, seat, moveLen, move) {
  vectors.push({ game, operation, stateLen, state: Uint8Array.from(state), seat, moveLen, move: Uint8Array.from(move) })
}
const step = (game, state, seat, move) => add(game, "step", state.length, state, seat, move.length, move)
const result = (game, state) => add(game, "result", state.length, state, 0, 0, [])

const INT_MIN = -2147483648
const INT_MAX = 2147483647
const oddSeats = [-1, 2, 3, 255, 256, INT_MIN, INT_MAX]
const oddLengths = [-1, INT_MIN, INT_MAX, limits.state + 1, limits.move + 1, 65536]

function build() {
  const rng = makePrng(SEED ^ 0x0d1f)
  for (const game of ["takeaway", "lines"]) add(game, "initial", 0, [], 0, 0, [])

  // Takeaway: every state, seat and one-byte move near the legal region.
  for (let remaining = 0; remaining <= 15; remaining++) {
    for (let next = 0; next <= 2; next++) {
      result("takeaway", [remaining, next])
      for (let seat = -1; seat <= 2; seat++) {
        for (let take = 0; take <= 5; take++) step("takeaway", [remaining, next], seat, [take])
      }
    }
  }

  // Playouts with a cloud of illegal calls around every legal one.
  for (let n = 0; n < PLAYOUTS; n++) {
    for (const game of ["takeaway", "lines"]) {
      let state = direct(game, "initial", 0, [], 0, 0, []).output
      for (let turn = 0; turn < 16; turn++) {
        result(game, state)
        if (direct(game, "result", state.length, state, 0, 0, []).status !== 0) {
          step(game, state, turn % 2, [rng.range(4)])
          break
        }
        const seat = game === "takeaway" ? state[1] : turn % 2
        let move
        if (game === "takeaway") move = [1 + rng.range(Math.min(3, state[0]))]
        else {
          const empty = [...state.keys()].filter(i => state[i] === 0)
          move = [rng.pick(empty)]
        }
        step(game, state, 1 - seat, move)
        step(game, state, rng.pick(oddSeats), move)
        step(game, state, seat, [rng.range(256)])
        step(game, state, seat, rng.range(2) === 0 ? [] : [move[0], rng.range(256)])
        // Lengths that disagree with what the host wrote.
        add(game, "step", rng.pick(oddLengths), state, seat, move.length, move)
        add(game, "step", state.length, state, seat, rng.pick(oddLengths), move)
        add(game, "step", state.length + 1 + rng.range(3), state, seat, move.length, move)
        add(game, "step", rng.range(state.length), state, seat, move.length, move)
        add(game, "result", rng.pick(oddLengths), state, 0, 0, [])
        add(game, "result", state.length + 1, state, 0, 0, [])
        // One corrupted state byte.
        const corrupt = Uint8Array.from(state)
        corrupt[rng.range(corrupt.length)] = rng.range(5)
        step(game, corrupt, seat, move)
        result(game, corrupt)
        step(game, state, seat, move)
        state = direct(game, "step", state.length, state, seat, move.length, move).output
      }
    }
  }

  // Random states that are close to well formed, and fully random bytes.
  for (let n = 0; n < RANDOM; n++) {
    const game = n % 2 === 0 ? "lines" : "takeaway"
    const natural = game === "lines" ? 9 : 2
    const length = n % 5 === 0 ? rng.range(14) : natural
    const state = new Uint8Array(length)
    const spread = n % 7 === 0 ? 256 : game === "lines" ? 3 : 16
    for (let i = 0; i < length; i++) state[i] = rng.range(spread)
    const move = new Uint8Array(n % 11 === 0 ? rng.range(4) : 1)
    for (let i = 0; i < move.length; i++) move[i] = rng.range(n % 3 === 0 ? 256 : 10)
    step(game, state, n % 13 === 0 ? rng.pick(oddSeats) : rng.range(2), move)
    result(game, state)
  }

  // The largest state and move a host may send.
  for (const game of ["takeaway", "lines"]) {
    const state = new Uint8Array(limits.state).fill(1)
    const move = new Uint8Array(limits.move).fill(1)
    step(game, state, 0, move)
    result(game, state)
  }
}

test("differential: the compiled Zig modules, the Lean reference and wasmi agree on every call", () => {
  assert.ok(existsSync(ORACLE), `Lean oracle not found at ${ORACLE}. Run \`lake build\` in verify/lean.`)
  build()
  const lines = vectors.map(v =>
    [v.game, v.operation, v.stateLen, hex(v.state), v.seat, v.moveLen, hex(v.move)].join(" "))
  const input = lines.join("\n") + "\n"
  const oracle = spawnSync(ORACLE, [], { input, encoding: "utf8", maxBuffer: 1 << 30 })
  assert.equal(oracle.status, 0, "the Lean oracle failed: " + oracle.stderr)
  const answers = oracle.stdout.split("\n")
  assert.equal(answers.pop(), "")
  assert.equal(answers.length, vectors.length, "the Lean oracle answers every vector")

  const statuses = { takeaway: new Map(), lines: new Map() }
  const results = { takeaway: new Set(), lines: new Set() }
  let hosted = 0
  vectors.forEach((v, index) => {
    const where = `vector ${index} (seed ${SEED}): ${lines[index]}`
    const zig = direct(v.game, v.operation, v.stateLen, v.state, v.seat, v.moveLen, v.move)
    assert.equal(answers[index], `${zig.status} ${hex(zig.output)}`, "Zig vs Lean, " + where)
    const tally = statuses[v.game]
    if (v.operation === "step") {
      const bucket = zig.status < 0 ? zig.status : 1
      tally.set(bucket, (tally.get(bucket) ?? 0) + 1)
    }
    if (v.operation === "result" && zig.status >= 0) results[v.game].add(zig.status)

    // The same call through the pinned interpreter, when a host could make it.
    const hostable = v.stateLen === v.state.length && v.moveLen === v.move.length && v.seat >= 0 && v.seat <= 255
    if (!hostable) return
    hosted++
    const wasmi = runWasm(games[v.game].bytes, OPS.indexOf(v.operation), v.state, v.seat, v.move)
    if (zig.status < 0) assert.deepEqual(wasmi, { ok: false, reason: "rejected" }, "wasmi vs Zig, " + where)
    else {
      const expected = v.operation === "result" ? Uint8Array.of(zig.status) : zig.output
      assert.deepEqual(wasmi, { ok: true, output: expected }, "wasmi vs Zig, " + where)
    }
  })

  // The corpus must reach every reject reason the rules have, every result code, and accepted steps.
  for (const code of [-1, -2, -3, -4, -5, -7, 1]) {
    for (const game of ["takeaway", "lines"]) {
      assert.ok(statuses[game].get(code) > 0, `${game}: no vector reached status ${code}`)
    }
  }
  assert.ok(statuses.lines.get(-6) > 0, "lines: no vector reached CellTaken")
  assert.deepEqual([...results.takeaway].sort(), [0, 1, 2])
  assert.deepEqual([...results.lines].sort(), [0, 1, 2, 3])
  const summary = game => [...statuses[game]].sort((a, b) => b[0] - a[0])
    .map(([code, count]) => `${code === 1 ? "accepted" : code}:${count}`).join(" ")
  const steps = vectors.filter(v => v.operation === "step").length
  console.log(`differential: ${vectors.length} vectors, 0 mismatches, ${hosted} also through wasmi`)
  console.log(`  ${steps} steps by status: takeaway ${summary("takeaway")}`)
  console.log(`  ${steps} steps by status: lines ${summary("lines")}`)
})
