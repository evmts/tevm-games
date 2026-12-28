import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { loadRuntime, ops } from "./host.mjs"

// Run after `node runtime/build.mjs`:  node --test runtime/test.mjs
// The same cases run natively with `cargo test --manifest-path runtime/Cargo.toml`.
const run = await loadRuntime(await readFile(new URL("wasmi.wasm", import.meta.url)))
const none = new Uint8Array(0)

const leb = value => {
  const out = []
  for (;;) {
    const byte = value & 0x7f
    value >>>= 7
    if (value === 0) return [...out, byte]
    out.push(byte | 0x80)
  }
}
const section = (id, body) => [id, ...leb(body.length), ...body]
const list = items => [...leb(items.length), ...items.flat()]
const named = text => [...leb(text.length), ...Buffer.from(text)]
const body = code => [...leb(code.length + 2), 0x00, ...code, 0x0b]

// A counter game. The state is one byte, the turn. A seat may move when it equals the turn's
// parity. Seat 0 wins once the turn reaches 3. The workspace is at 1024.
function game({ imported = false, start = false, pages = [2, 2], extra = false,
  // state[0] = 0; return 1
  initial = [0x41, 0x80, 0x08, 0x41, 0x00, 0x3a, 0x00, 0x00, 0x41, 0x01],
  result = [0x41, 0x80, 0x08, 0x2d, 0x00, 0x00, 0x41, 0x03, 0x4f] } = {}) {
  const offset = imported ? 1 : 0
  const exports = [
    [...named("memory"), 2, 0],
    ...["game_abi", "game_buffer", "game_initial", "game_step", "game_result"]
      .map((name, index) => [...named(name), 0, offset + index]),
    ...(extra ? [[...named("extra"), 0, offset]] : [])
  ]
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, list([[0x60, 0x00, 0x01, 0x7f], [0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f], [0x60, 0x01, 0x7f, 0x01, 0x7f]])),
    ...(imported ? section(2, list([[...named("env"), ...named("f"), 0x00, 0x00]])) : []),
    ...section(3, list([[0], [0], [0], [1], [2]])),
    ...section(5, list([[0x01, ...pages]])),
    ...section(7, list(exports)),
    ...(start ? section(8, [offset]) : []),
    ...section(10, list([
      body([0x41, 0x01]),
      body([0x41, 0x80, 0x08]),
      body(initial),
      // if (seat != (state[0] & 1)) return -1; state[0] += 1; return 1
      body([0x20, 0x01, 0x41, 0x80, 0x08, 0x2d, 0x00, 0x00, 0x41, 0x01, 0x71, 0x47, 0x04, 0x40, 0x41, 0x7f, 0x0f, 0x0b,
        0x41, 0x80, 0x08, 0x41, 0x80, 0x08, 0x2d, 0x00, 0x00, 0x41, 0x01, 0x6a, 0x3a, 0x00, 0x00, 0x41, 0x01]),
      body(result)
    ]))
  ])
}

const output = outcome => {
  assert.equal(outcome.ok, true, outcome.reason)
  return [...outcome.output]
}
const refusal = outcome => {
  assert.equal(outcome.ok, false)
  return outcome.reason
}

test("plays a game", () => {
  const module = game()
  let state = Uint8Array.from(output(run(module, ops.initial, none, 0, none)))
  assert.deepEqual([...state], [0])
  assert.deepEqual(output(run(module, ops.result, state, 0, none)), [0])
  assert.equal(refusal(run(module, ops.step, state, 1, Uint8Array.of(1))), "rejected")
  for (let turn = 0; turn < 3; turn++) {
    state = Uint8Array.from(output(run(module, ops.step, state, turn % 2, Uint8Array.of(1))))
  }
  assert.deepEqual([...state], [3])
  assert.deepEqual(output(run(module, ops.result, state, 0, none)), [1])
})

test("refuses inputs out of range", () => {
  const module = game()
  assert.equal(refusal(run(module, 3, none, 0, none)), "input")
  assert.equal(refusal(run(module, ops.step, new Uint8Array(4097), 0, none)), "input")
  assert.equal(refusal(run(module, ops.step, Uint8Array.of(0), 0, new Uint8Array(1025))), "input")
  assert.equal(refusal(run(module, ops.step, Uint8Array.of(0), 256, Uint8Array.of(1))), "input")
  // Inputs are checked before the module.
  assert.equal(refusal(run(new Uint8Array(65537), 3, none, 0, none)), "input")
})

test("refuses modules outside the game ABI", () => {
  for (const parts of [
    { imported: true }, { start: true }, { pages: [1, 2] }, { pages: [2, 3] }, { extra: true },
    // f32.const 0; drop; i32.const 0
    { result: [0x43, 0, 0, 0, 0, 0x1a, 0x41, 0x00] }
  ]) {
    assert.equal(refusal(run(game(parts), ops.initial, none, 0, none)), "module", JSON.stringify(parts))
  }
  assert.equal(refusal(run(new Uint8Array(65537), ops.initial, none, 0, none)), "module")
  assert.equal(refusal(run(game().subarray(0, 8), ops.initial, none, 0, none)), "module")
})

test("stops a game that does not halt, then keeps working", () => {
  // loop br 0 end; i32.const 0
  const endless = game({ result: [0x03, 0x40, 0x0c, 0x00, 0x0b, 0x41, 0x00] })
  assert.equal(refusal(run(endless, ops.result, Uint8Array.of(0), 0, none)), "trap")
  assert.deepEqual(output(run(game(), ops.initial, none, 0, none)), [0])
})

test("reports invalid results", () => {
  assert.equal(refusal(run(game({ result: [0x41, 0x04] }), ops.result, Uint8Array.of(0), 0, none)), "output")
  // i32.const -1
  assert.equal(refusal(run(game({ initial: [0x41, 0x7f] }), ops.initial, none, 0, none)), "output")
})

test("a build replaces the interpreter only after its checks pass", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tevm-game-runtime-"))
  try {
    for (const name of ["build.mjs", "Cargo.toml", "Cargo.lock"]) {
      await copyFile(new URL(name, import.meta.url), join(directory, name))
    }
    // CARGO is node itself, so `cargo build ...` runs this file, named `build`, as its script.
    await writeFile(join(directory, "build"), `
const { copyFileSync, mkdirSync } = require("node:fs")
const release = process.argv[process.argv.indexOf("--target-dir") + 1] + "/wasm32-unknown-unknown/release"
mkdirSync(release, { recursive: true })
copyFileSync(process.env.BUILT_WASM, release + "/tevm_game_runtime.wasm")
`)
    const installed = join(directory, "wasmi.wasm")
    const built = join(directory, "built.wasm")
    const build = () => spawnSync(process.execPath, [join(directory, "build.mjs")], {
      cwd: directory, encoding: "utf8",
      env: { ...process.env, CARGO: process.execPath, CARGO_TARGET_DIR: join(directory, "target"), BUILT_WASM: built }
    })

    // The empty module compiles but exports nothing.
    await writeFile(installed, "previous")
    await writeFile(built, game().subarray(0, 8))
    const failed = build()
    assert.notEqual(failed.status, 0)
    assert.match(failed.stderr, /does not export memory/)
    assert.equal(await readFile(installed, "utf8"), "previous")

    const valid = await readFile(new URL("wasmi.wasm", import.meta.url))
    await writeFile(built, valid)
    const passed = build()
    assert.equal(passed.status, 0, passed.stderr)
    assert.deepEqual(await readFile(installed), valid)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
