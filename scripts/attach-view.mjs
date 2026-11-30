import { readFileSync, writeFileSync } from "node:fs"
import { limits, loadRuntime, ops } from "../runtime/host.mjs"

// node scripts/attach-view.mjs rules.wasm view.wasm game.wasm
//
// Stores the view module (games/view.zig) in the custom section `tevm.view.v1` of the rules
// module. The pinned interpreter ignores custom sections, so the result plays exactly as the
// rules do. Its hash differs, and that hash is the game: the board ships with the rules.

export const viewSection = "tevm.view.v1"
const EMPTY = new Uint8Array(0)

function leb(value) {
  const out = []
  do {
    const byte = value & 0x7f
    value >>>= 7
    out.push(value ? byte | 0x80 : byte)
  } while (value)
  return out
}

/** How many `tevm.view.v1` sections a module has. Throws when its sections are malformed. */
export function countViews(module, label = "module") {
  const bad = () => new Error(label + ": not a WebAssembly module.")
  if (Buffer.compare(Buffer.from(module.subarray(0, 8)), Buffer.from("0061736d01000000", "hex"))) throw bad()
  let at = 8
  const number = () => {
    let value = 0
    for (let shift = 0; shift < 35; shift += 7) {
      if (at >= module.length) throw bad()
      const byte = module[at++]
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
    throw bad()
  }
  let count = 0
  while (at < module.length) {
    const id = module[at++]
    const end = number() + at
    if (end > module.length) throw bad()
    if (id === 0) {
      const name = number()
      if (at + name > end) throw bad()
      if (Buffer.from(module.subarray(at, at + name)).toString("latin1") === viewSection) count++
    }
    at = end
  }
  return count
}

/** The rules module followed by one `tevm.view.v1` section that holds `view`. Checks nothing. */
export function withView(rules, view) {
  const name = Buffer.from(viewSection)
  const body = Buffer.concat([Buffer.from(leb(name.length)), name, view])
  return Buffer.concat([rules, Buffer.from([0, ...leb(body.length)]), body])
}

// A scene is whole records of [shape, x, y, width, height, palette, seat, move] (games/view.zig).
function wellFormed(scene) {
  if (scene.length % 8 || scene.length > 128 * 8) return false
  for (let at = 0; at < scene.length; at += 8) {
    const seat = scene[at + 6]
    if (scene[at] > 1 || scene[at + 5] > 4 || (seat > 1 && seat !== 255)) return false
  }
  return true
}

/** Returns the rules module with the view attached, after the pinned interpreter accepts both. */
export async function attachView(rules, view) {
  if (countViews(rules, "rules") || countViews(view, "view")) throw new Error("The game already carries a view.")
  const game = withView(rules, view)
  if (game.length > limits.module) {
    throw new Error("The game with its view is " + game.length + " bytes. The limit is " + limits.module + ".")
  }
  const run = await loadRuntime(readFileSync(new URL("../runtime/wasmi.wasm", import.meta.url)))
  const opening = run(game, ops.initial, EMPTY, 0, EMPTY)
  if (!opening.ok) throw new Error("The interpreter refuses the game: " + opening.reason + ".")
  const blank = run(view, ops.initial, EMPTY, 0, EMPTY)
  if (!blank.ok) throw new Error("The view does not speak the game ABI: " + blank.reason + ".")
  const scene = run(view, ops.step, opening.output, 0, EMPTY)
  if (!scene.ok || !wellFormed(scene.output)) {
    throw new Error("The view does not draw the opening state: " + (scene.ok ? "malformed scene" : scene.reason) + ".")
  }
  return game
}

if (import.meta.main) {
  const [rules, view, out] = process.argv.slice(2)
  if (!out) throw new Error("Usage: node scripts/attach-view.mjs rules.wasm view.wasm game.wasm")
  const game = await attachView(readFileSync(rules), readFileSync(view))
  writeFileSync(out, game)
  console.log(out + ": " + game.length + " bytes, rules and view.")
}
