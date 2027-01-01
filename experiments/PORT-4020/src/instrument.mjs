// Turns a published game module into one the search kernel can call directly, millions of times a
// second, with the result every call would have had in a fresh instance.
//
// The shipped interpreter gets that guarantee by building a new instance per call. Here the module
// is rewritten instead: every store also records which bytes it dirtied, `fresh` puts exactly those
// back, and loops and function entries draw on a budget so no game can hang the page. Anything the
// rewriter does not fully understand is declined. It never guesses.

const PAGE2 = 131072
/** Charged per call for an over-estimate of the instructions run. The interpreter stops at 1,000,000. */
export const budget = 250_000

export class Declined extends Error {}
const decline = why => { throw new Declined(why) }

const leb = value => { const out = []; do { const b = value & 127; value >>>= 7; out.push(value ? b | 128 : b) } while (value); return out }
const sleb = value => { const out = []; for (;;) { const b = value & 127; value >>= 7; if ((value === 0 && !(b & 64)) || (value === -1 && b & 64)) { out.push(b); return out } out.push(b | 128) } }
const section = (id, body) => [id, ...leb(body.length), ...body]

class Reader {
  constructor(bytes, at = 0, end = bytes.length) { this.bytes = bytes; this.at = at; this.end = end }
  byte() { if (this.at >= this.end) decline("the module is truncated"); return this.bytes[this.at++] }
  uint() { let v = 0, s = 0, b; do { b = this.byte(); v += (b & 127) * 2 ** s; s += 7 } while (b & 128); return v }
  skipLeb() { while (this.byte() & 128); }
  take(n) { const from = this.at; this.at += n; if (this.at > this.end) decline("the module is truncated"); return this.bytes.subarray(from, this.at) }
}

// Opcodes. Only the ones named here appear in generated code.
const I32 = 0x7f, I64 = 0x7e
const get = i => [0x20, ...leb(i)], set = i => [0x21, ...leb(i)]
const gget = i => [0x23, ...leb(i)], gset = i => [0x24, ...leb(i)]
const num = v => [0x41, ...sleb(v)], big = v => [0x42, ...sleb(v)]
const call = i => [0x10, ...leb(i)]
const when = (test, body) => [...test, 0x04, 0x40, ...body, 0x0b]
const LT = 0x49, GT = 0x4b, LE = 0x4d, GE = 0x4f, ADD = 0x6a, SUB = 0x6b, AND = 0x71
const loads = { 0x28: [I32, 4], 0x29: [I64, 8], 0x2c: [I32, 1], 0x2d: [I32, 1], 0x2e: [I32, 2], 0x2f: [I32, 2], 0x30: [I64, 1], 0x31: [I64, 1], 0x32: [I64, 2], 0x33: [I64, 2], 0x34: [I64, 4], 0x35: [I64, 4] }
const stores = { 0x36: [I32, 4, 2], 0x37: [I64, 8, 3], 0x3a: [I32, 1, 0], 0x3b: [I32, 2, 1], 0x3c: [I64, 1, 0], 0x3d: [I64, 2, 1], 0x3e: [I64, 4, 2] }

/** Rewrites one function body. Returns its bytes with stores and loops instrumented. */
function rewrite(bytes, names) {
  const reader = new Reader(bytes)
  const groups = reader.uint()
  for (let i = 0; i < groups; i++) { reader.uint(); reader.byte() }
  const locals = bytes.subarray(0, reader.at)
  const out = [], open = []
  let count = 0
  const charge = () => { out.push(...gget(names.fuel)); const at = out.length + 1; out.push(0x41, 0x80, 0x80, 0x80, 0x80, 0x00, ...names.charge); return at }
  const settle = (at, cost) => { for (let i = 0; i < 5; i++) out[at + i] = (cost >>> (7 * i)) & 127 | (i < 4 ? 128 : 0) }
  const entry = charge()
  while (reader.at < reader.end) {
    const from = reader.at, op = reader.byte()
    count++
    const copy = () => { for (let i = from; i < reader.at; i++) out.push(bytes[i]) }
    if (op === 0x02 || op === 0x03 || op === 0x04) {
      reader.skipLeb(); copy()
      open.push(op === 0x03 ? { at: charge(), count } : null)
    } else if (op === 0x0b) {
      const loop = open.pop()
      if (loop) settle(loop.at, count - loop.count + 1)
      copy()
    } else if (stores[op]) {
      reader.uint()
      const offset = reader.uint()
      out.push(...num(offset | 0), ...call(names.store[op]))
    } else if (names.load && loads[op]) {
      reader.uint()
      const offset = reader.uint()
      out.push(...num(offset | 0), ...call(names.load[op]))
    } else if (op === 0xfc) {
      const sub = reader.uint()
      if (sub === 10) { reader.byte(); reader.byte(); out.push(...call(names.copy)) }
      else if (sub === 11) { reader.byte(); out.push(...call(names.fill)) }
      else decline("the module uses instruction 0xfc " + sub)
    } else {
      if (op === 0x0c || op === 0x0d || op === 0x10 || (op >= 0x20 && op <= 0x24) || op === 0x41 || op === 0x42 || op === 0x3f || op === 0x40) reader.skipLeb()
      else if (op === 0x0e) { const n = reader.uint(); for (let i = 0; i <= n; i++) reader.uint() }
      else if (op === 0x11) { reader.uint(); reader.uint() }
      else if (loads[op]) { reader.uint(); reader.uint() }
      else if (op === 0x00 || op === 0x01 || op === 0x05 || op === 0x0f || op === 0x1a || op === 0x1b ||
        (op >= 0x45 && op <= 0x5a) || (op >= 0x67 && op <= 0x8a) || op === 0xa7 || op === 0xac || op === 0xad || (op >= 0xc0 && op <= 0xc4)) { /* no immediates */ }
      else decline("the module uses instruction 0x" + op.toString(16))
      copy()
    }
  }
  settle(entry, count)
  const body = [...locals, ...out]
  return [...leb(body.length), ...body]
}

function stepOf(rest, count) {
  const r = new Reader(rest)
  for (let i = 0; i < count; i++) {
    const name = String.fromCharCode(...r.take(r.uint()))
    r.byte()
    const index = r.uint()
    if (name === "game_step") return index
  }
  decline("the module has no game_step")
}

/** The memory a new instance starts with, from the module's own data segments. */
function image(module) {
  const memory = new WebAssembly.Instance(module, {}).exports.memory
  return new Uint8Array(memory.buffer).slice()
}

/**
 * Instruments a game module that the shipped interpreter has already accepted.
 * `buffer` is what its `game_buffer()` returned there. With `watch`, it also records whether a
 * call read any byte of the move. A refusal that never looked at the move holds for every move.
 */
export function instrument(bytes, buffer, watch = false) {
  const pristine = image(new WebAssembly.Module(bytes))
  if (pristine.length !== PAGE2) decline("the module's memory is not two pages")
  const reader = new Reader(bytes, 8)
  const parts = new Map(), order = []
  while (reader.at < reader.end) {
    const id = reader.byte(), body = reader.take(reader.uint())
    if (id) { parts.set(id, body); order.push(id) }
  }
  const items = id => { const r = new Reader(parts.get(id) ?? [0]); return { count: r.uint(), rest: r.bytes.slice(r.at) } }
  const types = items(1), functions = items(3), globals = items(6), exports = items(7), data = items(11)

  // Game globals: remember which are mutable, and their initial constants.
  const mutable = []
  {
    const r = new Reader(globals.rest)
    for (let i = 0; i < globals.count; i++) {
      r.byte(); const varies = r.byte(), from = r.at, op = r.byte()
      if (op !== 0x41 && op !== 0x42) decline("a global has an initial value that is not a constant")
      r.skipLeb()
      const init = [...r.bytes.slice(from, r.at)]
      if (r.byte() !== 0x0b) decline("a global has a computed initial value")
      if (varies) mutable.push([...init, ...gset(i)])
    }
  }

  // Four regions, each restored on its own: below the workspace, the state, the move, above it.
  const a = buffer & ~7, c = (buffer + 4096) & ~7, d = Math.min((buffer + 5120 + 7) & ~7, PAGE2)
  const regions = [[0, a], [a, c], [c, d], [d, PAGE2]]
  const g = globals.count
  const low = r => g + 2 * r, high = r => g + 2 * r + 1
  const fuel = g + 8, starved = g + 9, touched = g + 10, looked = g + 11
  const T = types.count
  const signatures = [[[I32, I32], []], [[I32, I32, I32], []], [[I32, I64, I32], []], [[], []], [[I32], [I64]], [[I32, I64], []], [[], [I32]], [[I32, I32], [I32]], [[I32, I32], [I64]], [[I32, I32, I32, I32], [I64]]]
  const type = signatures.map(([p, r]) => [0x60, p.length, ...p, r.length, ...r])
  const F = functions.count, segment = data.count
  const added = []
  const define = (sig, locals, body) => { added.push({ sig, body: [...(locals ? [1, locals, I32] : [0]), ...body, 0x0b] }); return F + added.length - 1 }

  // mark(from, to): record a write to [from, to). Most writes are to the stack, below the workspace.
  const hull = r => [...when([...get(0), ...gget(low(r)), LT], [...get(0), ...gset(low(r))]), ...when([...get(1), ...gget(high(r)), GT], [...get(1), ...gset(high(r))])]
  const overlaps = r => [...get(0), ...num(regions[r][1]), LT, ...get(1), ...num(regions[r][0]), GT, AND]
  const mark = define(0, 0, [
    ...when([...get(1), ...num(a), LE], [...hull(0), 0x0f]),
    ...when(overlaps(0), hull(0)),
    ...when(overlaps(1), [...hull(1), ...num(1), ...gset(touched)]),
    ...when(overlaps(2), hull(2)),
    ...when(overlaps(3), hull(3))
  ])
  const names = { fuel, store: {} }
  // The store runs first, so an out-of-bounds write traps exactly as it would have.
  for (const [op, [kind, size, align]] of Object.entries(stores)) {
    names.store[op] = define(kind === I64 ? 2 : 1, 1, [
      ...get(0), ...get(2), ADD, 0x22, 3, ...get(0), LT, 0x04, 0x40, 0x00, 0x0b,
      ...get(3), ...get(1), Number(op), align, 0,
      ...get(3), ...get(3), ...num(size), ADD, ...call(mark)
    ])
  }
  if (watch) {
    names.load = {}
    for (const [op, [kind, size]] of Object.entries(loads)) names.load[op] = define(kind === I64 ? 8 : 7, 1, [
      ...get(0), ...get(1), ADD, 0x22, 2, ...get(0), LT, 0x04, 0x40, 0x00, 0x0b,
      ...when([...get(2), ...num(d), LT, ...get(2), ...num(size), ADD, ...num(c), GT, AND], [...num(1), ...gset(looked)]),
      ...get(2), Number(op), 0, 0
    ])
  }
  const range = [...when(get(2), [...get(0), ...get(0), ...get(2), ADD, ...call(mark)])]
  names.copy = define(1, 0, [
    ...(watch ? when([...get(1), ...num(d), LT, ...get(1), ...get(2), ADD, ...num(c), GT, AND], [...num(1), ...gset(looked)]) : []),
    ...get(0), ...get(1), ...get(2), 0xfc, 10, 0, 0, ...range])
  names.fill = define(1, 0, [...get(0), ...get(1), ...get(2), 0xfc, 11, 0, ...range])
  // Follows `global.get fuel; i32.const cost`.
  names.charge = [SUB, ...gset(fuel), ...when([...gget(fuel), ...num(0), 0x48], [...num(1), ...gset(starved), 0x00])]
  // Restores a region's dirty hull, widened to whole words, from the pristine image.
  const restore = r => {
    const [from, to] = regions[r]
    if (from === to) return []
    let zeros = from
    while (zeros < to && pristine[zeros] === 0) zeros++
    zeros &= ~7
    return when([...gget(low(r)), ...gget(high(r)), LT], [
      ...gget(low(r)), ...num(-8), AND, ...set(0),
      ...when([...get(0), ...num(from), LT], [...num(from), ...set(0)]),
      ...gget(high(r)), ...num(7), ADD, ...num(-8), AND, ...set(1),
      ...when([...get(1), ...num(to), GT], [...num(to), ...set(1)]),
      ...get(1), ...num(zeros), LE, 0x04, 0x40,
      0x03, 0x40, ...get(0), ...big(0), 0x37, 3, 0, ...get(0), ...num(8), ADD, 0x22, 0, ...get(1), LT, 0x0d, 0, 0x0b,
      0x05, ...get(0), ...get(0), ...get(1), ...get(0), SUB, 0xfc, 8, ...leb(segment), 0, 0x0b,
      ...num(PAGE2), ...gset(low(r)), ...num(0), ...gset(high(r))
    ])
  }
  const scratch = (sig, body) => { added.push({ sig, body: [1, 2, I32, ...body, 0x0b] }); return F + added.length - 1 }
  const fresh = scratch(3, [...restore(0), ...restore(2), ...restore(3), ...mutable.flat(), ...num(budget), ...gset(fuel)])
  const freshState = scratch(3, restore(1))
  const peek = define(4, 0, [...get(0), 0x29, 0, 0])
  const poke = define(5, 0, [...get(0), ...get(1), ...num(0), ...call(names.store[0x37])])
  const poke8 = define(0, 0, [...get(0), ...get(1), ...num(0), ...call(names.store[0x3a])])
  const seal = define(3, 0, [...num(0), ...gset(touched)])
  const wasTouched = define(6, 0, gget(touched))
  const wasStarved = define(6, 0, gget(starved))
  // play(stateLen, seat, moveLen, move): a step in a fresh instance whose state area is already
  // filled. Returns the game's answer, plus 2^32 when it wrote to the state and 2^33 when it read the move.
  const put = (at, shift) => [...num(at), ...get(3), ...num(shift), 0x76, ...num(0), ...call(names.store[0x3a])]
  const step = stepOf(exports.rest, exports.count)
  const play = define(9, 0, [
    ...call(fresh),
    ...when(get(2), put(buffer + 4096, 0)), ...when([...get(2), ...num(1), GT], put(buffer + 4097, 8)),
    ...num(0), ...gset(looked), ...num(0), ...gset(touched),
    ...get(0), ...get(1), ...get(2), ...call(step), 0xad,
    ...gget(touched), ...gget(looked), ...num(1), 0x74, 0x72, 0xad, ...big(32), 0x86, 0x84
  ])

  const code = new Reader(parts.get(10)), bodies = []
  if (code.uint() !== F) decline("the module's code does not match its functions")
  for (let i = 0; i < F; i++) for (const b of rewrite(code.take(code.uint()), names)) bodies.push(b)
  for (const { body } of added) bodies.push(...leb(body.length), ...body)

  const export_ = (name, index) => [...leb(name.length), ...new TextEncoder().encode(name), 0, ...leb(index)]
  const state = [...[0, 1, 2, 3].flatMap(() => [I32, 1, ...num(PAGE2), 0x0b, I32, 1, ...num(0), 0x0b]),
    I32, 1, ...num(budget), 0x0b, ...[0, 1, 2].flatMap(() => [I32, 1, ...num(0), 0x0b])]
  parts.set(1, [...leb(T + type.length), ...types.rest, ...type.flat()])
  parts.set(3, [...leb(F + added.length), ...functions.rest, ...added.flatMap(f => leb(T + f.sig))])
  parts.set(6, [...leb(g + 12), ...globals.rest, ...state])
  const extra = { fresh, fresh_state: freshState, peek, poke, poke8, seal, touched: wasTouched, starved: wasStarved, play }
  parts.set(7, [...leb(exports.count + 9), ...exports.rest, ...Object.entries(extra).flatMap(([name, index]) => export_(name, index))])
  parts.set(12, leb(segment + 1))
  parts.set(10, [...leb(F + added.length), ...bodies])

  const chunks = [new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])]
  for (const id of [1, 3, 4, 5, 6, 7, 9, 12, 10]) if (parts.has(id)) chunks.push(new Uint8Array([id, ...leb(parts.get(id).length)]), Uint8Array.from(parts.get(id)))
  const tail = [1, ...leb(PAGE2)], head = leb(segment + 1)
  chunks.push(new Uint8Array([11, ...leb(head.length + data.rest.length + tail.length + PAGE2), ...head]), Uint8Array.from(data.rest), new Uint8Array(tail), pristine)
  const whole = new Uint8Array(chunks.reduce((n, x) => n + x.length, 0))
  let at = 0
  for (const chunk of chunks) { whole.set(chunk, at); at += chunk.length }
  return whole
}
