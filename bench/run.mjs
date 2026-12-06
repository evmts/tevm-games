import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { performance } from "node:perf_hooks"
import { loadRuntime, ops } from "../runtime/host.mjs"

const args = new Set(process.argv.slice(2))
const smoke = args.has("--smoke") || process.env.BENCH_SMOKE === "1"
const jsonOut = args.has("--json")

const artifacts = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url), "utf8"))
const wasmiBytes = await readFile(new URL("../runtime/wasmi.wasm", import.meta.url))
const runWasm = await loadRuntime(wasmiBytes)

function hexToBytes(hex) {
  const bytes = new Uint8Array((hex.length - 2) / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16)
  }
  return bytes
}

function bytesToHex(bytes) {
  let out = "0x"
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

const linesModule = hexToBytes(artifacts.lines.runtime)
const takeawayModule = hexToBytes(artifacts.takeaway.runtime)
const EMPTY = new Uint8Array(0)

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function measure(name, unit, warmupBatches, sampleBatches, opsPerBatch, fn) {
  for (let w = 0; w < warmupBatches; w++) {
    for (let i = 0; i < opsPerBatch; i++) fn()
  }
  const perOpUs = []
  let totalMs = 0
  for (let s = 0; s < sampleBatches; s++) {
    const start = performance.now()
    for (let i = 0; i < opsPerBatch; i++) fn()
    const elapsedMs = performance.now() - start
    totalMs += elapsedMs
    perOpUs.push((elapsedMs * 1_000) / opsPerBatch)
  }
  perOpUs.sort((a, b) => a - b)
  const scale = unit === "ns/op" ? 1_000 : 1
  const totalOps = sampleBatches * opsPerBatch
  return {
    name,
    unit,
    samples: sampleBatches,
    opsPerBatch,
    totalOps,
    p50: percentile(perOpUs, 50) * scale,
    p95: percentile(perOpUs, 95) * scale,
    p99: percentile(perOpUs, 99) * scale,
    opsPerSec: totalMs > 0 ? (totalOps * 1_000) / totalMs : 0,
  }
}

// Precomputed valid inputs
const linesInit = runWasm(linesModule, ops.initial, EMPTY, 0, EMPTY)
assert.equal(linesInit.ok, true)
const linesMove0 = Uint8Array.from([4])

const takeawayInit = runWasm(takeawayModule, ops.initial, EMPTY, 0, EMPTY)
assert.equal(takeawayInit.ok, true)
const takeawayMove3 = Uint8Array.from([3])

// Full canonical playout sequences
const linesMoves = [0, 3, 1, 4, 2].map((c) => Uint8Array.from([c]))
const takeawayMoves = [3, 3, 3, 3, 1].map((t) => Uint8Array.from([t]))

// State encoding roundtrip samples
const sampleStates = [
  Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0]),
  Uint8Array.from([1, 2, 1, 2, 1, 0, 0, 2, 1]),
  Uint8Array.from([13, 0]),
  Uint8Array.from([4, 1]),
]
let encIdx = 0
let encChecksum = 0

const results = [
  measure(
    "Lines: WASM tick (single step)",
    "us/op",
    smoke ? 3 : 8,
    smoke ? 12 : 35,
    smoke ? 20 : 60,
    () => {
      const res = runWasm(linesModule, ops.step, linesInit.output, 0, linesMove0)
      assert.equal(res.ok, true)
      assert.equal(res.output[4], 1)
    },
  ),
  measure(
    "Lines: full WASM playout (5 moves)",
    "us/op",
    smoke ? 2 : 6,
    smoke ? 10 : 25,
    smoke ? 5 : 15,
    () => {
      let state = runWasm(linesModule, ops.initial, EMPTY, 0, EMPTY).output
      for (let t = 0; t < linesMoves.length; t++) {
        const next = runWasm(linesModule, ops.step, state, t % 2, linesMoves[t])
        assert.equal(next.ok, true)
        state = next.output
      }
      const res = runWasm(linesModule, ops.result, state, 0, EMPTY)
      assert.equal(res.ok, true)
      assert.equal(res.output[0], 1)
    },
  ),
  measure(
    "Takeaway: WASM tick (single step)",
    "us/op",
    smoke ? 3 : 8,
    smoke ? 12 : 35,
    smoke ? 20 : 60,
    () => {
      const res = runWasm(takeawayModule, ops.step, takeawayInit.output, 0, takeawayMove3)
      assert.equal(res.ok, true)
      assert.equal(res.output[0], 10)
    },
  ),
  measure(
    "Takeaway: full WASM playout (5 moves)",
    "us/op",
    smoke ? 2 : 6,
    smoke ? 10 : 25,
    smoke ? 5 : 15,
    () => {
      let state = runWasm(takeawayModule, ops.initial, EMPTY, 0, EMPTY).output
      for (let t = 0; t < takeawayMoves.length; t++) {
        const next = runWasm(takeawayModule, ops.step, state, t % 2, takeawayMoves[t])
        assert.equal(next.ok, true)
        state = next.output
      }
      const res = runWasm(takeawayModule, ops.result, state, 0, EMPTY)
      assert.equal(res.ok, true)
      assert.equal(res.output[0], 1)
    },
  ),
  measure(
    "State hex <-> bytes encoding",
    "ns/op",
    smoke ? 4 : 10,
    smoke ? 15 : 40,
    smoke ? 5_000 : 20_000,
    () => {
      const state = sampleStates[encIdx & 3]
      encIdx++
      const hex = bytesToHex(state)
      const back = hexToBytes(hex)
      encChecksum ^= back[0] ^ back.length
    },
  ),
]

assert.ok(encChecksum >= 0)

if (jsonOut) {
  console.log(JSON.stringify({ smoke, games: Object.keys(artifacts).sort(), results }, null, 2))
} else {
  console.log(`tevm-games WASM arcade benchmark (mode=${smoke ? "smoke" : "full"})`)
  console.log(
    "workload".padEnd(40) +
      "p50".padStart(14) +
      "p95".padStart(14) +
      "p99".padStart(14) +
      "ops/sec".padStart(16) +
      "total ops".padStart(12),
  )
  console.log("-".repeat(110))
  for (const r of results) {
    console.log(
      r.name.padEnd(40) +
        `${r.p50.toFixed(2)} ${r.unit}`.padStart(14) +
        `${r.p95.toFixed(2)} ${r.unit}`.padStart(14) +
        `${r.p99.toFixed(2)} ${r.unit}`.padStart(14) +
        Math.round(r.opsPerSec).toLocaleString("en-US").padStart(16) +
        r.totalOps.toLocaleString("en-US").padStart(12),
    )
  }
}
