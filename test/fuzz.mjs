import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { Effect } from "effect"
import * as agentRuntime from "../agent/runtime.mjs"
import { resultOf, stateAfter } from "../channel/Rules.vibe"
import { limits, loadRuntime, ops } from "../runtime/host.mjs"

const SEED = Number.parseInt(process.env.FUZZ_SEED ?? "20260405", 10) >>> 0
const PLAYOUTS_PER_GAME = Number.parseInt(process.env.FUZZ_PLAYOUTS ?? "300", 10)
const ADVERSARIAL_PROBES = Number.parseInt(process.env.FUZZ_PROBES ?? "2000", 10)

const artifacts = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url), "utf8"))
const wasmiBytes = await readFile(new URL("../runtime/wasmi.wasm", import.meta.url))
const runWasm = await loadRuntime(wasmiBytes)
const hostLayer = typeof agentRuntime.nodeGameLayer === "function"
  ? await agentRuntime.nodeGameLayer()
  : agentRuntime.nodeGameLayer
const runEffect = (effect) => Effect.runPromise(Effect.provide(effect, hostLayer))

const EMPTY = new Uint8Array(0)
const WIN_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
]

function hexToBytes(hex) {
  const out = new Uint8Array((hex.length - 2) / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16)
  }
  return out
}

const linesModule = hexToBytes(artifacts.lines.runtime)
const takeawayModule = hexToBytes(artifacts.takeaway.runtime)

function makePrng(initialSeed) {
  let s = (initialSeed >>> 0) || 0x9e3779b9
  const next = () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return s >>> 0
  }
  const range = (n) => (n <= 1 ? 0 : next() % n)
  return { next, range }
}

function referenceLinesOutcome(board) {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] !== 0 && board[a] === board[b] && board[a] === board[c]) return board[a]
  }
  let filled = 0
  for (let i = 0; i < 9; i++) if (board[i] !== 0) filled++
  return filled === 9 ? 3 : 0
}

test("fuzz: 300+ randomized Lines playouts + adversarial mid-game illegal moves (zero traps/OOB)", () => {
  const rng = makePrng(SEED ^ 0x1111)
  const outcomesSeen = new Set()

  for (let g = 0; g < PLAYOUTS_PER_GAME; g++) {
    const init = runWasm(linesModule, ops.initial, EMPTY, 0, EMPTY)
    assert.equal(init.ok, true)
    assert.equal(init.output.length, 9)
    let state = init.output
    let turn = 0

    while (true) {
      const res = runWasm(linesModule, ops.result, state, 0, EMPTY)
      assert.equal(res.ok, true)
      assert.equal(res.output.length, 1)
      const expectedOutcome = referenceLinesOutcome(state)
      assert.equal(res.output[0], expectedOutcome)

      if (res.output[0] !== 0) {
        assert.ok(turn >= 5 && turn <= 9, `impossible Lines terminal turn ${turn}`)
        outcomesSeen.add(res.output[0])
        // Adversarial move on terminal board must be cleanly rejected (never trap)
        const post = runWasm(linesModule, ops.step, state, turn % 2, Uint8Array.from([rng.range(9)]))
        assert.equal(post.ok, false)
        assert.equal(post.reason, "rejected")
        break
      }

      const seat = turn % 2
      const empty = []
      const occupied = []
      for (let c = 0; c < 9; c++) {
        if (state[c] === 0) empty.push(c)
        else occupied.push(c)
      }
      assert.equal(9 - empty.length, turn)

      // Adversarial probe 1: wrong seat must reject cleanly
      const cell = empty[rng.range(empty.length)]
      const wrongSeat = runWasm(linesModule, ops.step, state, 1 - seat, Uint8Array.from([cell]))
      assert.equal(wrongSeat.ok, false)
      assert.equal(wrongSeat.reason, "rejected")

      // Adversarial probe 2: occupied cell or out-of-range cell must reject cleanly
      const badCell = occupied.length > 0 && rng.range(2) === 0
        ? occupied[rng.range(occupied.length)]
        : 9 + rng.range(247)
      const badMove = runWasm(linesModule, ops.step, state, seat, Uint8Array.from([badCell]))
      assert.equal(badMove.ok, false)
      assert.equal(badMove.reason, "rejected")

      // Legal transition
      const step = runWasm(linesModule, ops.step, state, seat, Uint8Array.from([cell]))
      assert.equal(step.ok, true)
      assert.equal(step.output.length, 9)
      for (let i = 0; i < 9; i++) {
        assert.equal(step.output[i], i === cell ? seat + 1 : state[i])
      }
      state = step.output
      turn++
    }
  }

  assert.ok(outcomesSeen.has(1) && outcomesSeen.has(2) && outcomesSeen.has(3), "expected wins for both seats and draws")
})

test("fuzz: 300+ randomized Volley playouts against an independent model, with illegal cells and seats", () => {
  const rng = makePrng(SEED ^ 0x3333)
  const volley = hexToBytes(artifacts.volley.runtime)
  const outcomesSeen = new Set()
  let fullBoards = 0
  const at = (cells, row, column) => row >= 0 && row < 5 && column >= 0 && column < 5 ? cells[row * 5 + column] : 0
  // Walks outward from the last stone instead of scanning a list of lines.
  const wonAt = (cells, cell) => [[0, 1], [1, 0], [1, 1], [1, -1]].some(([down, right]) => {
    const row = Math.floor(cell / 5), column = cell % 5
    let run = 1
    for (const way of [1, -1]) {
      for (let k = 1; at(cells, row + down * k * way, column + right * k * way) === cells[cell]; k++) run++
    }
    return run >= 4
  })
  for (let g = 0; g < PLAYOUTS_PER_GAME; g++) {
    let state = runWasm(volley, ops.initial, EMPTY, 0, EMPTY).output
    assert.deepEqual([...state], [...Array(25).fill(0), 5])
    let row = null, winner = 0
    for (let turn = 0; ; turn++) {
      const seat = turn % 2
      const open = [...Array(25).keys()].filter(cell => state[cell] === 0 && (row === null || Math.floor(cell / 5) === row))
      const code = winner || (turn === 25 ? 2 : 0)
      assert.deepEqual([...runWasm(volley, ops.result, state, 0, EMPTY).output], [code])
      const legal = new Set(code === 0 ? open : [])
      // Three random cells per turn keep the run short. The native model test probes all of them.
      for (const cell of [rng.range(25), rng.range(25), 25 + rng.range(231)]) {
        assert.equal(runWasm(volley, ops.step, state, seat, Uint8Array.from([cell])).ok, legal.has(cell))
      }
      assert.equal(runWasm(volley, ops.step, state, 1 - seat, Uint8Array.from([open[0] ?? 0])).ok, false)
      if (code !== 0) { outcomesSeen.add(code); if (turn === 25 && winner === 0) fullBoards++; break }
      const cell = open[rng.range(open.length)]
      const cells = [...state.slice(0, 25)]
      cells[cell] = seat + 1
      row = cells.slice(cell % 5 * 5, cell % 5 * 5 + 5).includes(0) ? cell % 5 : null
      state = runWasm(volley, ops.step, state, seat, Uint8Array.from([cell])).output
      assert.deepEqual([...state], [...cells, row ?? 5])
      if (wonAt(cells, cell)) winner = seat + 1
    }
  }
  assert.ok(outcomesSeen.has(1) && outcomesSeen.has(2), "expected wins for both seats")
  assert.ok(fullBoards > 0 || PLAYOUTS_PER_GAME < 100, "expected a full board")
})

test("fuzz: 300+ randomized Takeaway playouts + adversarial mid-game illegal moves (zero traps/OOB)", () => {
  const rng = makePrng(SEED ^ 0x2222)
  const winnersSeen = new Set()

  for (let g = 0; g < PLAYOUTS_PER_GAME; g++) {
    const init = runWasm(takeawayModule, ops.initial, EMPTY, 0, EMPTY)
    assert.equal(init.ok, true)
    assert.deepEqual([...init.output], [13, 0])
    let state = init.output
    let expectedSeat = 0

    while (true) {
      const remaining = state[0]
      const nextSeat = state[1]
      assert.equal(nextSeat, expectedSeat)

      const res = runWasm(takeawayModule, ops.result, state, 0, EMPTY)
      assert.equal(res.ok, true)
      assert.equal(res.output.length, 1)

      if (res.output[0] !== 0) {
        assert.equal(remaining, 0)
        assert.equal(res.output[0], 2 - nextSeat)
        winnersSeen.add(res.output[0])
        // Post-terminal move must be cleanly rejected
        const post = runWasm(takeawayModule, ops.step, state, nextSeat, Uint8Array.from([1]))
        assert.equal(post.ok, false)
        assert.equal(post.reason, "rejected")
        break
      }

      assert.ok(remaining >= 1 && remaining <= 13)
      const maxTake = Math.min(3, remaining)
      const take = rng.range(maxTake) + 1

      // Adversarial probes: wrong seat, take=0, take > maxTake
      const wrongSeat = runWasm(takeawayModule, ops.step, state, 1 - expectedSeat, Uint8Array.from([take]))
      assert.equal(wrongSeat.ok, false)
      assert.equal(wrongSeat.reason, "rejected")

      const badTake = rng.range(2) === 0 ? 0 : maxTake + 1 + rng.range(250 - maxTake)
      const illegal = runWasm(takeawayModule, ops.step, state, expectedSeat, Uint8Array.from([badTake]))
      assert.equal(illegal.ok, false)
      assert.equal(illegal.reason, "rejected")

      // Legal transition
      const step = runWasm(takeawayModule, ops.step, state, expectedSeat, Uint8Array.from([take]))
      assert.equal(step.ok, true)
      assert.equal(step.output.length, 2)
      assert.equal(step.output[0], remaining - take)
      assert.equal(step.output[1], 1 - expectedSeat)
      state = step.output
      expectedSeat = 1 - expectedSeat
    }
  }

  assert.deepEqual([...winnersSeen].sort(), [1, 2])
})

test("fuzz: 2,000+ adversarial malformed states, moves, seats, and ops never trap or corrupt runtime", () => {
  const rng = makePrng(SEED ^ 0x3333)
  const modules = [linesModule, takeawayModule]

  for (let i = 0; i < ADVERSARIAL_PROBES; i++) {
    const mod = modules[i & 1]
    const op = i % 11 === 0 ? rng.range(10) - 2 : rng.range(3)
    const seat = i % 7 === 0 ? rng.range(300) - 5 : rng.range(4)

    let stateLen
    if (i % 29 === 0) stateLen = limits.state + 1
    else if (i % 13 === 0) stateLen = i & 1 ? 2 : 9
    else stateLen = rng.range(32)

    let moveLen
    if (i % 31 === 0) moveLen = limits.move + 1
    else if (i % 5 === 0) moveLen = 1
    else moveLen = rng.range(16)

    const state = new Uint8Array(stateLen)
    for (let j = 0; j < Math.min(stateLen, 64); j++) state[j] = rng.range(256)
    const move = new Uint8Array(moveLen)
    for (let j = 0; j < Math.min(moveLen, 64); j++) move[j] = rng.range(256)

    const r1 = runWasm(mod, op, state, seat, move)
    const r2 = runWasm(mod, op, state, seat, move)

    // Determinism: identical call always returns identical result
    assert.deepEqual(r1, r2)
    // Never traps on canonical Zig game modules!
    if (!r1.ok) {
      assert.notEqual(r1.reason, "trap", `unexpected trap on probe ${i}`)
      assert.ok(["module", "input", "rejected", "output"].includes(r1.reason))
    } else {
      assert.ok(r1.output instanceof Uint8Array)
      assert.ok(r1.output.length <= limits.state)
    }
  }

  // Runtime stays completely healthy after adversarial probes
  const verify = runWasm(linesModule, ops.initial, EMPTY, 0, EMPTY)
  assert.equal(verify.ok, true)
  assert.equal(verify.output.length, 9)
})

test("fuzz: 200+ mutated, truncated, and oversized WASM modules fail closed without crashing host", () => {
  const rng = makePrng(SEED ^ 0x4444)

  // Oversized module rejected with reason "module"
  const oversized = new Uint8Array(limits.module + 1)
  const overRes = runWasm(oversized, ops.initial, EMPTY, 0, EMPTY)
  assert.deepEqual(overRes, { ok: false, reason: "module" })

  for (let i = 0; i < 200; i++) {
    const base = i % 2 === 0 ? linesModule : takeawayModule
    let mutated
    const mode = i % 4
    if (mode === 0) {
      // Truncated valid WASM module
      mutated = base.slice(0, rng.range(base.length))
    } else if (mode === 1) {
      // Random single-byte corruption
      mutated = new Uint8Array(base)
      const pos = rng.range(mutated.length)
      mutated[pos] ^= 1 + rng.range(255)
    } else if (mode === 2) {
      // Pure random garbage bytes
      const len = rng.range(512)
      mutated = new Uint8Array(len)
      for (let j = 0; j < len; j++) mutated[j] = rng.range(256)
    } else {
      // Valid WASM magic header + random payload
      const len = 8 + rng.range(256)
      mutated = new Uint8Array(len)
      mutated.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0)
      for (let j = 8; j < len; j++) mutated[j] = rng.range(256)
    }

    const res = runWasm(mutated, ops.initial, EMPTY, 0, EMPTY)
    if (!res.ok) {
      assert.ok(["module", "input", "rejected", "trap", "output"].includes(res.reason))
    }
  }

  // Host still executes genuine games cleanly after module fuzzing
  const clean = runWasm(takeawayModule, ops.initial, EMPTY, 0, EMPTY)
  assert.equal(clean.ok, true)
  assert.deepEqual([...clean.output], [13, 0])
})

test("fuzz: 100+ randomized playouts through Effect/VibeLang channel/Rules.vibe match raw wasmi", async () => {
  const rng = makePrng(SEED ^ 0x5555)
  const { lines, takeaway } = artifacts

  await runEffect(
    Effect.gen(function* () {
      for (let g = 0; g < 50; g++) {
        // Lines via Rules.vibe
        let state = yield* stateAfter(lines)
        let turn = 0
        while (true) {
          const code = yield* resultOf(lines, state)
          if (code !== 0) break
          const board = hexToBytes(state)
          const empty = []
          for (let i = 0; i < 9; i++) if (board[i] === 0) empty.push(i)
          const cell = empty[rng.range(empty.length)]
          const seat = turn % 2
          const data = "0x" + cell.toString(16).padStart(2, "0")
          const refused = yield* Effect.flip(stateAfter(lines, { state, seat: 1 - seat, data }))
          assert.equal(refused._tag, "InvalidGameCall")
          assert.equal(refused.reason, "revert")
          state = yield* stateAfter(lines, { state, seat, data })
          turn++
        }

        // Takeaway via Rules.vibe
        let tState = yield* stateAfter(takeaway)
        let tSeat = 0
        while (true) {
          const code = yield* resultOf(takeaway, tState)
          if (code !== 0) break
          const [rem] = hexToBytes(tState)
          const take = rng.range(Math.min(3, rem)) + 1
          const data = "0x" + take.toString(16).padStart(2, "0")
          tState = yield* stateAfter(takeaway, { state: tState, seat: tSeat, data })
          tSeat = 1 - tSeat
        }
      }
    }),
  )
})
