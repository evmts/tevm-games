// Hostile game modules. The games allocate nothing, so the resource limits that matter are
// the interpreter's: fuel, the fixed two-page memory, the table limit and the call stack.
// Every module here is built byte by byte (test/support/wasm-game.mjs), run through the
// pinned wasmi build, and must end in one named reason without ever breaking the host.

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { loadRuntime, ops } from "../runtime/host.mjs"
import { base, gameModule, hexToBytes, limits, makePrng, op, referenceRun } from "./support/wasm-game.mjs"

const SEED = Number.parseInt(process.env.FUZZ_SEED ?? "20260405", 10) >>> 0
const GENERATED = Number.parseInt(process.env.FUZZ_MODULES ?? "1500", 10)
const FUEL_SAMPLES = Number.parseInt(process.env.FUZZ_FUEL_SAMPLES ?? "64", 10)

const artifacts = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url), "utf8"))
const wasmiBytes = await readFile(new URL("../runtime/wasmi.wasm", import.meta.url))
const runWasm = await loadRuntime(wasmiBytes)
const takeaway = hexToBytes(artifacts.takeaway.runtime)
const EMPTY = new Uint8Array(0)

function healthy() {
  const clean = runWasm(takeaway, ops.initial, EMPTY, 0, EMPTY)
  assert.deepEqual(clean, { ok: true, output: Uint8Array.of(13, 0) })
}

const forever = op.loop(op.br(0))
// state[0..4] as a little-endian counter: spin that many times, then return 0.
const spin = [
  ...op.const(base), ...op.load(), ...op.set(1),
  ...op.block(op.loop([
    ...op.get(1), ...op.eqz, ...op.brIf(1),
    ...op.get(1), ...op.const(1), ...op.sub, ...op.set(1),
    ...op.br(0),
  ])),
  ...op.const(0),
]
const counter = n => Uint8Array.of(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff)

test("hostile: each resource limit ends in its named reason", () => {
  const cases = [
    // Fuel.
    ["a result that never halts", { result: [...forever, ...op.const(0)] }, ops.result, "trap"],
    ["a step that never halts", { step: [...forever, ...op.const(0)] }, ops.step, "trap"],
    ["an initial that never halts", { initial: [...forever, ...op.const(0)] }, ops.initial, "trap"],
    ["a game_abi that never halts", { abi: [...forever, ...op.const(1)] }, ops.initial, "trap"],
    ["a game_buffer that never halts", { buffer: [...forever, ...op.const(base)] }, ops.initial, "trap"],
    ["unbounded recursion", { result: [...op.get(0), ...op.call(5)], helper: [...op.get(0), ...op.call(5)] }, ops.result, "trap"],
    // Memory.
    ["memory.grow is refused, so the result is -1", { result: [...op.const(1), ...op.grow] }, ops.result, "rejected"],
    ["a write one byte past the memory", { step: [...op.const(limits.memory), ...op.const(1), ...op.store8, ...op.const(1)] }, ops.step, "trap"],
    ["a read that straddles the end of the memory", { result: [...op.const(limits.memory - 3), ...op.load()] }, ops.result, "trap"],
    ["a write at a negative address", { step: [...op.const(-1), ...op.const(1), ...op.store8, ...op.const(1)] }, ops.step, "trap"],
    ["one page", { memory: [0x01, 0x01, 0x01] }, ops.initial, "module"],
    ["three pages", { memory: [0x01, 0x03, 0x03] }, ops.initial, "module"],
    ["two pages that may grow to three", { memory: [0x01, 0x02, 0x03] }, ops.initial, "module"],
    ["two pages with no maximum", { memory: [0x00, 0x02] }, ops.initial, "module"],
    ["a 4 GiB maximum", { memory: [0x01, 0x02, 0x80, 0x80, 0x04] }, ops.initial, "module"],
    ["a shared memory", { memory: [0x03, 0x02, 0x02] }, ops.initial, "module"],
    // Workspace.
    ["a workspace one byte too high", { buffer: op.const(limits.memory - limits.workspace + 1) }, ops.initial, "module"],
    ["a negative workspace address", { buffer: op.const(-8) }, ops.initial, "module"],
    // Tables.
    ["a table above the element limit", { table: 4097 }, ops.initial, "module"],
    // Traps.
    ["unreachable", { result: [...op.unreachable, ...op.const(0)] }, ops.result, "trap"],
    ["division by zero", { result: [...op.const(1), ...op.const(0), 0x6d] }, ops.result, "trap"],
    ["INT_MIN / -1", { result: [...op.const(-2147483648), ...op.const(-1), 0x6d] }, ops.result, "trap"],
    // Outputs.
    ["a state one byte too long", { step: op.const(limits.state + 1) }, ops.step, "output"],
    ["a result above 3", { result: op.const(4) }, ops.result, "output"],
    ["a negative initial length", { initial: op.const(-1) }, ops.initial, "output"],
    // Structure.
    ["an import", { imports: true }, ops.initial, "module"],
    ["a start function", { start: 0 }, ops.initial, "module"],
    ["a sixth export", { extraExport: true }, ops.initial, "module"],
    ["a float operator", { result: [0x43, 0, 0, 0, 0, 0x1a, ...op.const(0)] }, ops.result, "module"],
    ["the wrong ABI version", { abi: op.const(2) }, ops.initial, "module"],
  ]
  for (const [label, parts, operation, reason] of cases) {
    const module = gameModule({ locals: 1, ...parts })
    const state = Uint8Array.of(0)
    const first = runWasm(module, operation, state, 0, Uint8Array.of(1))
    assert.deepEqual(first, { ok: false, reason }, label)
    assert.deepEqual(runWasm(module, operation, state, 0, Uint8Array.of(1)), first, label + " (again)")
    healthy()
  }
})

test("hostile: the limits are exact at their boundaries", () => {
  // The highest workspace address that still fits is accepted, and the whole state is read back.
  const top = limits.memory - limits.workspace
  const high = gameModule({ buffer: op.const(top), step: op.const(limits.state) })
  const state = new Uint8Array(limits.state).fill(0xa5)
  const full = runWasm(high, ops.step, state, 0, new Uint8Array(limits.move).fill(0x5a))
  assert.equal(full.ok, true)
  assert.deepEqual(full.output, state)
  // The move region is the last 1024 bytes of that workspace: its last byte is readable.
  const lastMoveByte = gameModule({
    buffer: op.const(top),
    result: [...op.const(limits.memory - 1), ...op.load8, ...op.const(3), 0x71],
  })
  assert.deepEqual(runWasm(lastMoveByte, ops.result, EMPTY, 0, EMPTY), { ok: true, output: Uint8Array.of(0) })
  // A table at the element limit is accepted.
  assert.equal(runWasm(gameModule({ table: 4096 }), ops.initial, EMPTY, 0, EMPTY).ok, true)
  // Results 0..3 pass through, and memory.size is always two pages.
  for (let code = 0; code <= 3; code++) {
    assert.deepEqual(runWasm(gameModule({ result: op.const(code) }), ops.result, EMPTY, 0, EMPTY),
      { ok: true, output: Uint8Array.of(code) })
  }
  assert.deepEqual(runWasm(gameModule({ result: op.size }), ops.result, EMPTY, 0, EMPTY),
    { ok: true, output: Uint8Array.of(2) })
  healthy()
})

test("hostile: fuel is one deterministic threshold on every interpreter instance", async () => {
  const module = gameModule({ locals: 1, result: spin })
  const outcome = (run, n) => {
    const result = run(module, ops.result, counter(n), 0, EMPTY)
    if (result.ok) {
      assert.deepEqual(result.output, Uint8Array.of(0))
      return true
    }
    assert.equal(result.reason, "trap")
    return false
  }
  assert.equal(outcome(runWasm, 0), true)
  assert.equal(outcome(runWasm, 0x7fffffff), false)
  // The largest loop count that still finishes inside the fuel budget.
  let low = 0
  let high = 0x7fffffff
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2)
    if (outcome(runWasm, middle)) low = middle
    else high = middle
  }
  assert.ok(low > 1000 && low < 1_000_000, "fuel threshold " + low)
  const second = await loadRuntime(wasmiBytes)
  const rng = makePrng(SEED ^ 0x6666)
  for (let i = 0; i < FUEL_SAMPLES; i++) {
    const n = i % 2 === 0 ? rng.range(low + 1) : low + 1 + rng.range(0x7fffffff - low - 1)
    assert.equal(outcome(runWasm, n), n <= low, "loop count " + n)
    assert.equal(outcome(second, n), n <= low, "second instance, loop count " + n)
  }
  assert.equal(outcome(second, low), true)
  assert.equal(outcome(second, low + 1), false)
  healthy()
  console.log(`fuel: a spin loop runs ${low} iterations and traps at ${low + 1}; ${FUEL_SAMPLES} samples agree on two instances`)
})

// A generator of type-correct function bodies. Every generated module is valid and halts,
// so V8 can run it too and the two engines must agree on every outcome.
function generator(rng, parameters) {
  const counterLocal = parameters + 2
  const constants = [0, 1, 2, 3, -1, 4, 8, base, base + 1, base + limits.state, limits.state, limits.state + 1,
    limits.memory - 1, limits.memory, limits.memory - 4, 65536, 0x7fffffff, -2147483648]
  const binary = [0x6a, 0x6b, 0x6c, 0x6d, 0x6e, 0x6f, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
    0x46, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f]
  const unary = [0x45, 0x67, 0x68, 0x69]
  const loads = [[0x28, 2], [0x2d, 0], [0x2c, 0], [0x2f, 1], [0x2e, 1]]
  const stores = [[0x36, 2], [0x3a, 0], [0x3b, 1]]
  const local = () => rng.range(parameters + 2)
  const address = depth => rng.range(4) === 0
    ? expression(depth)
    : [...op.const(base + rng.range(64)), ...(rng.range(3) === 0 ? [...expression(depth), 0x71] : [])]
  function expression(depth) {
    const choice = depth <= 0 ? rng.range(2) : rng.range(10)
    switch (choice) {
      case 0: return op.const(rng.range(4) === 0 ? rng.next() | 0 : rng.pick(constants))
      case 1: return op.get(local())
      case 2: case 3: return [...expression(depth - 1), ...expression(depth - 1), rng.pick(binary)]
      case 4: return [...expression(depth - 1), rng.pick(unary)]
      case 5: {
        const [kind, align] = rng.pick(loads)
        return [...address(depth - 1), ...op.load(kind, rng.range(align + 1), rng.range(8))]
      }
      case 6: return rng.range(2) === 0 ? op.size : [...expression(depth - 1), ...op.grow]
      case 7: return [...expression(depth - 1), ...expression(depth - 1), ...expression(depth - 1), ...op.select]
      case 8: return [...expression(depth - 1), ...op.ifElse(expression(depth - 1), expression(depth - 1))]
      default: return [...expression(depth - 1), ...op.tee(local())]
    }
  }
  function statement(depth, inLoop) {
    const choice = rng.range(inLoop ? 5 : 7)
    switch (choice) {
      case 0: case 1: {
        const [kind, align] = rng.pick(stores)
        return [...address(depth), ...expression(depth), ...op.store(kind, rng.range(align + 1), rng.range(8))]
      }
      case 2: return [...expression(depth), ...op.set(local())]
      case 3: return [...expression(depth), ...op.drop]
      case 4: return [...expression(depth), ...op.if([...expression(depth), ...op.return])]
      case 5: return rng.range(8) === 0 ? [...expression(depth), ...op.if(op.unreachable)] : [...expression(depth), ...op.drop]
      default: {
        // A loop that runs 1 to 16 times on its own counter.
        const inner = []
        for (let i = rng.range(3) + 1; i > 0; i--) inner.push(...statement(depth - 1, true))
        return [
          ...op.const(rng.range(16) + 1), ...op.set(counterLocal),
          ...op.loop([...inner, ...op.get(counterLocal), ...op.const(1), ...op.sub, ...op.tee(counterLocal), ...op.brIf(0)]),
        ]
      }
    }
  }
  return () => {
    const out = []
    for (let i = rng.range(5); i > 0; i--) out.push(...statement(2, false))
    out.push(...expression(3))
    return out
  }
}

test("hostile: generated valid modules run the same on wasmi and on V8", () => {
  const rng = makePrng(SEED ^ 0x7777)
  const seen = { ok: 0, rejected: 0, trap: 0, output: 0 }
  let calls = 0
  for (let i = 0; i < GENERATED; i++) {
    const step = generator(rng, 3)
    const result = generator(rng, 1)
    const initial = generator(rng, 0)
    // Five extra locals: two scratch after the parameters, then the loop counter.
    const parts = { locals: 5, step: step(), result: result() }
    if (i % 3 === 0) parts.initial = initial()
    const module = gameModule(parts)
    assert.doesNotThrow(() => new WebAssembly.Module(module), "generated module " + i + " is valid")
    const state = new Uint8Array(rng.range(24))
    for (let j = 0; j < state.length; j++) state[j] = rng.range(256)
    const move = new Uint8Array(rng.range(8))
    for (let j = 0; j < move.length; j++) move[j] = rng.range(256)
    for (const operation of [ops.initial, ops.step, ops.result]) {
      const seat = rng.range(256)
      const expected = referenceRun(module, operation, state, seat, move)
      const actual = runWasm(module, operation, state, seat, move)
      assert.deepEqual(actual, expected, `module ${i}, op ${operation}, seed ${SEED}`)
      assert.notEqual(actual.reason, "module", "a valid module is never a module error")
      seen[actual.ok ? "ok" : actual.reason]++
      calls++
    }
  }
  for (const [reason, count] of Object.entries(seen)) assert.ok(count > 0, "the generator never produced " + reason)
  healthy()
  console.log(`generated: ${GENERATED} modules, ${calls} calls, wasmi == V8 on all (${JSON.stringify(seen)})`)
})
