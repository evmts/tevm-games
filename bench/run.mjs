// Tick, playout and replay benchmarks for the game runtime, with a parity gate.
//
//   node bench/run.mjs            full run
//   node bench/run.mjs --smoke    short run for CI
//   node bench/run.mjs --json     machine-readable results
//   node bench/run.mjs --prove-gate   corrupt the baseline and require the parity gate to notice
//
// Two engines run every workload: `wasmi` is the pinned interpreter every host ships
// (runtime/wasmi.wasm) and `v8` compiles and runs the same game module directly as a baseline.
// Both start from the module bytes and a fresh instance on every call. Samples
// are interleaved round by round (wasmi, v8, wasmi, v8, ...) so machine drift lands on both.
// `cold` rows time the first call on a fresh interpreter instance.
//
// Parity gate: before any timing, every workload and a seeded corpus of random playouts run
// on both engines. One differing byte fails the run with exit status 1. The tolerance is 0.

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { performance } from "node:perf_hooks"
import { loadRuntime, ops } from "../runtime/host.mjs"
import { hexToBytes, makePrng, referenceRun } from "../test/support/wasm-game.mjs"

const args = new Set(process.argv.slice(2))
const smoke = args.has("--smoke") || process.env.BENCH_SMOKE === "1"
const jsonOut = args.has("--json")
const SEED = Number.parseInt(process.env.BENCH_SEED ?? "20260405", 10) >>> 0
const PARITY_PLAYOUTS = Number.parseInt(process.env.BENCH_PARITY_PLAYOUTS ?? (smoke ? "40" : "200"), 10)

const artifacts = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url), "utf8"))
const interpreter = await WebAssembly.compile(await readFile(new URL("../runtime/wasmi.wasm", import.meta.url)))
const wasmi = await loadRuntime(interpreter)
const games = { lines: hexToBytes(artifacts.lines.runtime), takeaway: hexToBytes(artifacts.takeaway.runtime) }
const EMPTY = new Uint8Array(0)
const proveGate = args.has("--prove-gate")
let v8Calls = 0
// `--prove-gate` corrupts one byte of every 97th baseline answer. The gate must then fail.
const v8 = !proveGate ? referenceRun : (...call) => {
  const answer = referenceRun(...call)
  if (answer.ok && answer.output.length && ++v8Calls % 97 === 0) answer.output[0] ^= 1
  return answer
}
const engines = { wasmi, v8 }

function bytesToHex(bytes) {
  let out = "0x"
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

/** Plays `moves` from the initial state and returns the final state and result code. */
function replay(run, game, moves) {
  let state = run(game, ops.initial, EMPTY, 0, EMPTY).output
  for (let turn = 0; turn < moves.length; turn++) {
    const next = run(game, ops.step, state, turn % 2, moves[turn])
    assert.equal(next.ok, true)
    state = next.output
  }
  const result = run(game, ops.result, state, 0, EMPTY)
  assert.equal(result.ok, true)
  return Uint8Array.of(...state, result.output[0])
}

const cells = list => list.map(cell => Uint8Array.of(cell))
const linesWin = cells([0, 3, 1, 4, 2])
const linesDraw = cells([0, 1, 2, 4, 3, 5, 7, 6, 8])
const takeawayShort = cells([3, 3, 3, 3, 1])
const takeawayLong = cells([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
const linesStart = wasmi(games.lines, ops.initial, EMPTY, 0, EMPTY).output
const takeawayStart = wasmi(games.takeaway, ops.initial, EMPTY, 0, EMPTY).output

// Each workload returns bytes. `expected` is the answer both engines must give.
const workloads = [
  {
    name: "Lines: WASM tick (single step)", batch: smoke ? 20 : 60,
    run: engine => engine(games.lines, ops.step, linesStart, 0, linesWin[3]).output,
    expected: Uint8Array.of(0, 0, 0, 0, 1, 0, 0, 0, 0),
  },
  {
    name: "Lines: full WASM playout (5 moves)", batch: smoke ? 5 : 15,
    run: engine => replay(engine, games.lines, linesWin),
    expected: Uint8Array.of(1, 1, 1, 2, 2, 0, 0, 0, 0, 1),
  },
  {
    name: "Lines: replay to a draw (9 moves)", batch: smoke ? 3 : 8,
    run: engine => replay(engine, games.lines, linesDraw),
    expected: Uint8Array.of(1, 2, 1, 1, 2, 2, 2, 1, 1, 3),
  },
  {
    name: "Takeaway: WASM tick (single step)", batch: smoke ? 20 : 60,
    run: engine => engine(games.takeaway, ops.step, takeawayStart, 0, takeawayShort[0]).output,
    expected: Uint8Array.of(10, 1),
  },
  {
    name: "Takeaway: full WASM playout (5 moves)", batch: smoke ? 5 : 15,
    run: engine => replay(engine, games.takeaway, takeawayShort),
    expected: Uint8Array.of(0, 1, 1),
  },
  {
    name: "Takeaway: longest replay (13 moves)", batch: smoke ? 3 : 8,
    run: engine => replay(engine, games.takeaway, takeawayLong),
    expected: Uint8Array.of(0, 1, 1),
  },
]

// ---------------------------------------------------------------- parity gate

function equal(a, b) {
  return a.ok === b.ok && a.reason === b.reason &&
    (a.ok ? Buffer.compare(Buffer.from(a.output), Buffer.from(b.output)) === 0 : true)
}

function parity() {
  let calls = 0
  let mismatches = 0
  const compare = (game, operation, state, seat, move) => {
    const a = wasmi(game, operation, state, seat, move)
    const b = v8(game, operation, state, seat, move)
    calls++
    if (!equal(a, b)) mismatches++
    return a
  }
  for (const workload of workloads) {
    for (const engine of Object.values(engines)) {
      calls++
      if (Buffer.compare(Buffer.from(workload.run(engine)), Buffer.from(workload.expected)) !== 0) mismatches++
    }
  }
  const rng = makePrng(SEED)
  for (let n = 0; n < PARITY_PLAYOUTS; n++) {
    for (const game of [games.lines, games.takeaway]) {
      let state = compare(game, ops.initial, EMPTY, 0, EMPTY).output
      for (let turn = 0; turn < 16; turn++) {
        if (compare(game, ops.result, state, 0, EMPTY).output[0] !== 0) break
        // A random move, legal or not, from a random seat. Refusals must match too.
        const move = Uint8Array.of(rng.range(game === games.lines ? 10 : 5))
        const next = compare(game, ops.step, state, rng.range(8) === 0 ? rng.range(3) : turn % 2, move)
        if (next.ok) state = next.output
        else {
          const legal = game === games.lines ? [...state.keys()].find(i => state[i] === 0) : 1
          state = compare(game, ops.step, state, game === games.lines ? turn % 2 : state[1], Uint8Array.of(legal)).output
        }
      }
    }
  }
  return { calls, mismatches, playouts: PARITY_PLAYOUTS * 2, seed: SEED }
}

// ------------------------------------------------------------------- timing

function quantile(sorted, q) {
  if (sorted.length === 0) return 0
  const at = (sorted.length - 1) * q
  const low = Math.floor(at)
  const high = Math.ceil(at)
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low)
}

function summarize(name, engine, mode, unit, samples, opsPerSample) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  return {
    name, engine, mode, unit,
    samples: sorted.length,
    totalOps: sorted.length * opsPerSample,
    min: sorted[0],
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    iqr: quantile(sorted, 0.75) - quantile(sorted, 0.25),
    mean,
    opsPerSec: mean > 0 ? (unit === "ns/op" ? 1e9 : 1e6) / mean : 0,
  }
}

function sample(fn, batch) {
  const start = performance.now()
  for (let i = 0; i < batch; i++) fn()
  return ((performance.now() - start) * 1_000) / batch
}

async function measure() {
  const rounds = smoke ? 12 : 40
  const warmup = smoke ? 3 : 8
  const coldRounds = smoke ? 12 : 40
  const warm = new Map()
  for (const workload of workloads) {
    for (const engine of Object.keys(engines)) warm.set(workload.name + "|" + engine, [])
  }
  // Warm, interleaved: one sample of every workload on every engine per round.
  for (let round = -warmup; round < rounds; round++) {
    for (const workload of workloads) {
      for (const [engine, run] of Object.entries(engines)) {
        const perOp = sample(() => workload.run(run), workload.batch)
        if (round >= 0) warm.get(workload.name + "|" + engine).push(perOp)
      }
    }
  }
  const results = []
  for (const workload of workloads) {
    for (const engine of Object.keys(engines)) {
      results.push(summarize(workload.name, engine, "warm", "us/op", warm.get(workload.name + "|" + engine), workload.batch))
    }
  }
  // Cold: a fresh interpreter instance, then its first call. Interleaved between the two games.
  const cold = { lines: [], takeaway: [] }
  for (let round = 0; round < coldRounds; round++) {
    for (const [game, start, move] of [["lines", linesStart, linesWin[3]], ["takeaway", takeawayStart, takeawayShort[0]]]) {
      const begin = performance.now()
      const fresh = await loadRuntime(interpreter)
      const first = fresh(games[game], ops.step, start, 0, move)
      cold[game].push((performance.now() - begin) * 1_000)
      assert.equal(first.ok, true)
    }
  }
  results.push(summarize("Lines: first tick on a fresh interpreter", "wasmi", "cold", "us/op", cold.lines, 1))
  results.push(summarize("Takeaway: first tick on a fresh interpreter", "wasmi", "cold", "us/op", cold.takeaway, 1))
  // Encoding: the hex form every signed state travels in.
  const states = [linesStart, Uint8Array.of(1, 2, 1, 2, 1, 0, 0, 2, 1), takeawayStart, Uint8Array.of(4, 1)]
  let index = 0
  let checksum = 0
  const encoding = []
  const batch = smoke ? 5_000 : 20_000
  for (let round = -warmup; round < rounds; round++) {
    const perOp = sample(() => {
      const state = states[index++ & 3]
      const back = hexToBytes(bytesToHex(state))
      checksum += back.length === state.length && back[0] === state[0] ? 0 : 1
    }, batch)
    if (round >= 0) encoding.push(perOp * 1_000)
  }
  assert.equal(checksum, 0, "hex round trip changed a state")
  results.push(summarize("State hex <-> bytes encoding", "js", "warm", "ns/op", encoding, batch))
  return results
}

const gate = parity()
if (proveGate) {
  console.log(`gate proof: ${gate.mismatches} of ${gate.calls} calls flagged after corrupting the baseline`)
  process.exit(gate.mismatches > 0 ? 0 : 1)
}
const results = gate.mismatches === 0 ? await measure() : []

if (jsonOut) {
  console.log(JSON.stringify({ smoke, games: Object.keys(artifacts).sort(), parity: gate, results }, null, 2))
} else {
  console.log(`tevm-games WASM arcade benchmark (mode=${smoke ? "smoke" : "full"}, node ${process.version})`)
  console.log(`parity gate: ${gate.calls} calls on wasmi and V8 (${gate.playouts} seeded playouts, seed ${gate.seed}), ` +
    `${gate.mismatches} mismatches, tolerance 0`)
  if (results.length) {
    const column = (text, width) => String(text).padStart(width)
    console.log("workload".padEnd(44) + "engine".padEnd(7) + "mode".padEnd(5) + column("median", 15) + column("p95", 15) +
      column("p99", 15) + column("IQR", 15) + column("ops/sec", 12) + column("samples", 8))
    console.log("-".repeat(136))
    for (const r of results) {
      const value = number => `${number.toFixed(2)} ${r.unit}`
      console.log(r.name.padEnd(44) + r.engine.padEnd(7) + r.mode.padEnd(5) + column(value(r.median), 15) +
        column(value(r.p95), 15) + column(value(r.p99), 15) + column(value(r.iqr), 15) +
        column(Math.round(r.opsPerSec).toLocaleString("en-US"), 12) + column(r.samples, 8))
    }
  }
}
if (gate.mismatches !== 0) {
  console.error(`parity gate FAILED: ${gate.mismatches} of ${gate.calls} calls differ between wasmi and V8`)
  process.exit(1)
}
