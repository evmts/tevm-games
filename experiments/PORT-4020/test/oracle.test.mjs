import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { Declined, audit, createSearch, linkedExecutor, moveSizeOf, opening } from "../src/oracle.mjs"
import { reuse, shipped, snapshot } from "../src/baselines.mjs"
import { budget, instrument } from "../src/instrument.mjs"
import { games, kernels, out, run } from "../src/load.mjs"
import { lines, thaw } from "./reference.mjs"

const probe = kind => new Uint8Array(readFileSync(join(out, "probe-" + kind + ".wasm")))
const solve = (bytes, options) => {
  const state = opening(run, bytes)
  return createSearch(kernels.linked, linkedExecutor(bytes)).solve(state, { moveSize: moveSizeOf(run, bytes, state), ...options })
}
const slow = (bytes, executor, options) => createSearch(kernels.host, executor).solve(opening(run, bytes), options)
const all = solved => new Map(Array.from({ length: solved.positions }, (_, n) => {
  const { value, depth } = solved.describe(n)
  return [solved.position(n).join(""), [value === 3 ? 0 : value === 1 ? 1 : -1, value === 3 ? 0 : depth]]
}))

test("Takeaway: every pile matches the closed-form rule", () => {
  const solved = solve(games.takeaway)
  assert.equal(solved.verdict, 1)
  for (let n = 0; n < solved.positions; n++) {
    const [left, seat] = solved.position(n)
    assert.equal(solved.describe(n).value, left % 4 === 0 ? 2 - seat : seat + 1)
  }
  assert.ok(audit(run, games.takeaway, solved).line.length > 0)
})

test("Lines: all 5,478 positions, values and distances match an independent solver", () => {
  const solved = solve(games.lines)
  assert.equal(solved.verdict, 3)
  assert.equal(solved.positions, 5478)
  const actual = all(solved)
  assert.deepEqual(actual, sorted(actual, lines()))
  audit(run, games.lines, solved)
})

/** `expected` in the key order of `actual`, so a missing or extra key shows up as a difference. */
function sorted(actual, expected) {
  assert.equal(actual.size, expected.size)
  return new Map([...actual.keys()].map(key => [key, expected.get(key)]))
}

test("Thaw 5x2: every position matches an independent solver", () => {
  const solved = solve(games["thaw-5x2"])
  const actual = all(solved)
  assert.deepEqual(actual, sorted(actual, thaw(5, 2)))
  audit(run, games["thaw-5x2"], solved)
})

test("a game that keeps notes between calls gets the interpreter's answer; plain reuse is fooled", () => {
  for (const kind of ["tally", "bulk"]) {
    const bytes = probe(kind), truth = all(slow(bytes, shipped(run, bytes)))
    assert.deepEqual(all(solve(bytes)), truth)
    assert.deepEqual(all(slow(bytes, snapshot(bytes))), truth)
    assert.notDeepEqual(all(slow(bytes, reuse(bytes))), truth)
  }
})

test("a move that traps is a refused move, as on the interpreter", () => {
  const bytes = probe("crash"), solved = solve(bytes)
  assert.ok(solved.traps > 0)
  assert.deepEqual(all(solved), all(slow(bytes, shipped(run, bytes))))
})

test("games that can loop forever are solved, not hung on", () => {
  const solved = solve(probe("cycle"))
  assert.equal(solved.verdict, 3)
  assert.ok(solved.positions < 10)
  audit(run, probe("cycle"), solved)
})

test("two-byte moves are found and solved", () => {
  const solved = solve(probe("wide"))
  assert.equal(solved.moveSize, 2)
  assert.equal(solved.verdict, 1)
})

test("a creator is told about positions where nobody can move", () => {
  assert.equal(solve(probe("stuck")).stuck, 1)
  assert.equal(solve(games.lines).stuck, 0)
})

test("no verdict when it could be wrong", () => {
  assert.throws(() => solve(probe("spin")), /units of work/)
  assert.throws(() => solve(probe("both")), /both seats/)
  assert.throws(() => solve(games["thaw-5x2"], { nodes: 1000 }), /more positions/)
  const sneaky = probe("sneaky")
  assert.throws(() => audit(run, sneaky, solve(sneaky)), /moves of 3 bytes/)
})

test("the audit catches a wrong verdict", () => {
  const bytes = games.lines, solved = solve(bytes)
  const lie = { ...solved, position: n => n === 1 ? solved.position(2) : solved.position(n) }
  assert.throws(() => audit(run, bytes, lie, { samples: 0 }), Declined)
  assert.throws(() => audit(run, games.takeaway, solved), Declined)
})

test("instrumented calls equal the interpreter on random and malformed inputs", () => {
  let seed = 7
  const random = n => (seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0, (seed >>> 0) % n)
  let accepted = 0
  for (const [name, bytes] of Object.entries({ ...games, tally: probe("tally"), bulk: probe("bulk"), crash: probe("crash") })) {
    const { imports: { game }, buffer } = linkedExecutor(bytes)
    const memory = new Uint8Array(game.memory.buffer)
    let state = opening(run, bytes)
    for (let i = 0; i < 4000; i++) {
      const odd = random(20) === 0
      const from = odd ? Uint8Array.from({ length: random(30) }, () => random(5)) : state
      const seat = random(random(10) ? 2 : 256), move = Uint8Array.from({ length: random(12) ? 1 : random(5) }, () => random(random(4) ? 25 : 256))
      const want = run(bytes, 1, from, seat, move)
      game.fresh(); game.fresh_state()
      from.forEach((b, k) => game.poke8(buffer + k, b))
      move.forEach((b, k) => game.poke8(buffer + 4096 + k, b))
      let size
      try { size = game.step(from.length, seat, move.length) } catch { size = -1 }
      assert.equal(size >= 0, want.ok, name)
      if (!want.ok) continue
      const next = memory.slice(buffer, buffer + size)
      assert.deepEqual(next, want.output)
      accepted++
      if (!odd) state = run(bytes, 2, next, 0, new Uint8Array(0)).output?.[0] === 0 ? next : opening(run, bytes)
    }
  }
  assert.ok(accepted > 1000)
})

test("after `fresh`, all 128 KiB equal a new instance", () => {
  for (const kind of ["tally", "bulk", "crash"]) {
    const bytes = probe(kind), { imports: { game }, buffer } = linkedExecutor(bytes)
    const pristine = new Uint8Array(game.memory.buffer).slice()
    for (let move = 0; move < 60; move++) {
      game.fresh(); game.fresh_state()
      game.poke8(buffer, 9); game.poke8(buffer + 4096, move)
      try { game.step(2, 0, 1) } catch { /* trap */ }
      game.fresh(); game.fresh_state()
      assert.ok(Buffer.compare(new Uint8Array(game.memory.buffer), pristine) === 0)
    }
  }
})

test("unknown instructions are declined", () => {
  // The body of the last function gets a float constant: valid WebAssembly, outside the rewriter's subset.
  const module = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 4, 1, 1, 2, 2, 7, 10, 1, 6, 109, 101, 109, 111, 114, 121, 2, 0,
    10, 10, 1, 8, 0, 0x43, 0, 0, 0, 0, 0x1a, 0x0b])
  assert.throws(() => instrument(module, 0), Declined)
  assert.ok(budget < 1_000_000)
})

test("tree search returns legal, winning moves and is reproducible", () => {
  const bytes = games.takeaway, search = createSearch(kernels.linked, linkedExecutor(bytes)).searcher()
  for (let left = 1; left <= 13; left++) if (left % 4) {
    const { move, seat } = search(Uint8Array.of(left, 1), Infinity, 3, 3000)
    assert.equal(seat, 1)
    assert.equal(move[0], left % 4)
  }
  const big = createSearch(kernels.linked, linkedExecutor(games["thaw-5x5"])).searcher()
  const state = opening(run, games["thaw-5x5"])
  assert.deepEqual(big(state, Infinity, 9, 2000).move, big(state, Infinity, 9, 2000).move)
})
