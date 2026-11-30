import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Effect } from "effect"
import { nodeGameLayer } from "../agent/runtime.mjs"
import { resultOf, stateAfter } from "../channel/Rules.vibe"
import { attachView, withView } from "../scripts/attach-view.mjs"
import { compileGame } from "../scripts/compile-games.mjs"
import { projectBoard } from "../src/presentation.vibe"

const run = effect => Effect.runPromise(Effect.provide(effect, nodeGameLayer))
const bytes = hex => Buffer.from(hex.slice(2), "hex")
const hex = buffer => "0x" + buffer.toString("hex")
const records = scene => scene.slice(2).match(/.{16}/g) ?? []
// [seat, move] of every control, without repeats.
const controls = scene => [...new Set(records(scene).filter(record => record.slice(12, 14) !== "ff").map(record => record.slice(12)))]

// The real artifacts: the Zig rules, the Zig view, and the one module an author distributes.
const rules = compileGame(new URL("../games/takeaway.zig", import.meta.url))
const view = compileGame(new URL("../games/takeaway-view.zig", import.meta.url))
const game = hex(await attachView(bytes(rules), bytes(view)))

test("the view draws the canonical state and changes with every move", async () => {
  const opening = await run(stateAfter({ runtime: game }))
  const first = await run(projectBoard(game, opening))
  assert.equal(records(first).length, 1 + 13 + 3 + 6)
  assert.equal(records(first)[0], "000000ffff00ff00")
  assert.ok(records(first).includes("0018be3028020001"), "seat 0 has a control that takes exactly one")
  assert.deepEqual(controls(first), ["0001", "0002", "0003"])

  const next = await run(stateAfter({ runtime: game }, { state: opening, seat: 0, data: "0x03" }))
  const second = await run(projectBoard(game, next))
  assert.notEqual(second, first)
  assert.equal(records(second).length, 1 + 10 + 3 + 6)
  assert.deepEqual(controls(second), ["0101", "0102", "0103"])

  assert.deepEqual(controls(await run(projectBoard(game, "0x0201"))), ["0101", "0102"])
  assert.deepEqual(controls(await run(projectBoard(game, "0x0001"))), [])
  assert.equal(await run(projectBoard(game, opening)), first)
})

test("the view is outside consensus: the game plays exactly as its rules do", async () => {
  assert.notEqual(game, rules)
  let state = await run(stateAfter({ runtime: rules }))
  assert.equal(await run(stateAfter({ runtime: game })), state)
  for (const [turn, take] of [3, 3, 3, 3, 1].entries()) {
    const move = { state, seat: turn % 2, data: "0x0" + take }
    state = await run(stateAfter({ runtime: rules }, move))
    assert.equal(await run(stateAfter({ runtime: game }, move)), state)
    assert.equal(await run(resultOf({ runtime: game }, state)), await run(resultOf({ runtime: rules }, state)))
  }
  assert.equal(state, "0x0001")
})

test("a missing, duplicated or malformed view gives no board and no failure", async () => {
  const none = async (module, state = "0x0d00") => assert.equal(await run(projectBoard(module, state)), null)
  await none(rules)
  await none("0x")
  await none(game.slice(0, -2))
  await none(game, "0x0e00")
  await none(hex(withView(bytes(game), bytes(view))))
  await none(hex(withView(bytes(rules), Buffer.from("not a module"))))
  // The rules are a valid module, but refuse a step with no move.
  await none(hex(withView(bytes(rules), bytes(rules))))

  // A module that speaks the ABI and returns one record with an unknown shape.
  const work = mkdtempSync(join(tmpdir(), "tevm-view-"))
  try {
    const source = join(work, "bad.zig")
    writeFileSync(source, `var buffer: [5120]u8 = [_]u8{0} ** 5120;
export fn game_abi() i32 { return 1; }
export fn game_buffer() i32 { return @intCast(@intFromPtr(&buffer)); }
export fn game_initial() i32 { return 0; }
export fn game_step(state_len: i32, seat: i32, move_len: i32) i32 {
    for (buffer[0..8]) |*byte| byte.* = 0;
    buffer[0] = @intCast((state_len + seat + move_len) & 2);
    return 8;
}
export fn game_result(state_len: i32) i32 { return state_len & 0; }
`)
    const bad = bytes(compileGame(source))
    await none(hex(withView(bytes(rules), bad)))
    await assert.rejects(attachView(bytes(rules), bad), /does not draw/)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }

  await assert.rejects(attachView(bytes(game), bytes(view)), /already carries a view/)
  await assert.rejects(attachView(bytes(rules), bytes(game)), /already carries a view/)
  await assert.rejects(attachView(bytes(rules), bytes(rules)), /does not draw/)
  // The view followed by one 64KiB custom section named "x": a well-formed module that cannot fit.
  const padded = Buffer.concat([bytes(view), Buffer.from([0, 0x80, 0x80, 0x04, 1, 0x78]), Buffer.alloc(65534)])
  await assert.rejects(attachView(bytes(rules), padded), /The limit is 65536/)
})
