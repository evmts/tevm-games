// Builds game modules byte by byte, and runs them on V8 the way runtime/src/lib.rs runs
// them on wasmi. The fuzzers use both: a module is built here, run through the pinned
// interpreter, and the two answers must match.

export const limits = Object.freeze({ memory: 131072, state: 4096, move: 1024, workspace: 5120 })

export function leb(value) {
  const out = []
  let rest = value >>> 0
  do {
    const byte = rest & 0x7f
    rest >>>= 7
    out.push(rest ? byte | 0x80 : byte)
  } while (rest)
  return out
}

export function sleb(value) {
  const out = []
  let rest = value | 0
  for (;;) {
    const byte = rest & 0x7f
    rest >>= 7
    if ((rest === 0 && (byte & 0x40) === 0) || (rest === -1 && (byte & 0x40) !== 0)) {
      out.push(byte)
      return out
    }
    out.push(byte | 0x80)
  }
}

const section = (id, body) => [id, ...leb(body.length), ...body]
const list = items => [...leb(items.length), ...items.flat()]
const name = text => [...leb(text.length), ...Buffer.from(text)]

/** Instructions, as byte arrays. */
export const op = {
  const: value => [0x41, ...sleb(value)],
  get: index => [0x20, ...leb(index)],
  set: index => [0x21, ...leb(index)],
  tee: index => [0x22, ...leb(index)],
  load: (kind = 0x28, align = 2, offset = 0) => [kind, align, ...leb(offset)],
  store: (kind = 0x36, align = 2, offset = 0) => [kind, align, ...leb(offset)],
  load8: [0x2d, 0x00, 0x00],
  store8: [0x3a, 0x00, 0x00],
  grow: [0x40, 0x00],
  size: [0x3f, 0x00],
  unreachable: [0x00],
  drop: [0x1a],
  return: [0x0f],
  call: index => [0x10, ...leb(index)],
  block: body => [0x02, 0x40, ...body, 0x0b],
  loop: body => [0x03, 0x40, ...body, 0x0b],
  if: body => [0x04, 0x40, ...body, 0x0b],
  ifElse: (then, otherwise) => [0x04, 0x7f, ...then, 0x05, ...otherwise, 0x0b],
  br: depth => [0x0c, ...leb(depth)],
  brIf: depth => [0x0d, ...leb(depth)],
  select: [0x1b],
  eqz: [0x45],
  add: [0x6a],
  sub: [0x6b],
}

/** The workspace address of a built module unless `buffer` is replaced. */
export const base = 1024

const defaults = {
  abi: op.const(1),
  buffer: op.const(base),
  // state[0] = 0; return 1
  initial: [...op.const(base), ...op.const(0), ...op.store8, ...op.const(1)],
  // return stateLen
  step: op.get(0),
  result: op.const(0),
}

/**
 * A game module. `abi`, `buffer`, `initial`, `step` and `result` are function bodies without
 * the final `end`. `locals` is the number of extra i32 locals every function gets. `helper`
 * adds a sixth function of type (i32) -> i32 at index 5. Everything else breaks the game ABI
 * on purpose: `memory` (flag and limits), `table`, `imports`, `start`, `extraExport`.
 */
export function gameModule(parts = {}) {
  const code = { ...defaults, ...parts }
  const locals = parts.locals ?? 0
  const body = bytes => {
    const content = [...(locals ? [0x01, ...leb(locals), 0x7f] : [0x00]), ...bytes, 0x0b]
    return [...leb(content.length), ...content]
  }
  const offset = parts.imports ? 1 : 0
  const functions = [[0], [0], [0], [1], [2]]
  const bodies = [body(code.abi), body(code.buffer), body(code.initial), body(code.step), body(code.result)]
  if (parts.helper) {
    functions.push([2])
    bodies.push(body(parts.helper))
  }
  const memory = parts.memory ?? [0x01, 0x02, 0x02]
  const exports = [
    [...name("memory"), 0x02, 0x00],
    ...["game_abi", "game_buffer", "game_initial", "game_step", "game_result"]
      .map((text, index) => [...name(text), 0x00, index + offset]),
  ]
  if (parts.extraExport) exports.push([...name("extra"), 0x00, offset])
  const out = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  out.push(...section(1, list([
    [0x60, 0x00, 0x01, 0x7f],
    [0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f],
    [0x60, 0x01, 0x7f, 0x01, 0x7f],
  ])))
  if (parts.imports) out.push(...section(2, list([[...name("env"), ...name("f"), 0x00, 0x00]])))
  out.push(...section(3, list(functions)))
  if (parts.table !== undefined) out.push(...section(4, list([[0x70, 0x00, ...leb(parts.table)]])))
  out.push(...section(5, list([memory])))
  out.push(...section(7, list(exports)))
  if (parts.start !== undefined) out.push(...section(8, leb(parts.start)))
  out.push(...section(10, list(bodies)))
  return Uint8Array.from(out)
}

/**
 * What runtime/src/lib.rs `run` returns for a structurally valid game module, computed on V8.
 * It must not be given a module that loops forever: V8 has no fuel.
 */
export function referenceRun(bytes, operation, state, seat, move) {
  if (operation < 0 || operation > 2 || seat < 0 || seat > 255 ||
    state.length > limits.state || move.length > limits.move) return { ok: false, reason: "input" }
  let exports
  try {
    exports = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports
  } catch {
    return { ok: false, reason: "module" }
  }
  const trap = { ok: false, reason: "trap" }
  const memory = () => new Uint8Array(exports.memory.buffer)
  let address
  try {
    if (exports.game_abi() !== 1) return { ok: false, reason: "module" }
    address = exports.game_buffer()
  } catch {
    return trap
  }
  if (address < 0 || address > limits.memory - limits.workspace) return { ok: false, reason: "module" }
  let length
  try {
    if (operation === 2) {
      memory().set(state, address)
      const code = exports.game_result(state.length)
      if (code >= 0 && code <= 3) return { ok: true, output: Uint8Array.of(code) }
      return { ok: false, reason: code < 0 ? "rejected" : "output" }
    }
    if (operation === 0) {
      length = exports.game_initial()
      if (length < 0) return { ok: false, reason: "output" }
    } else {
      memory().set(state, address)
      memory().set(move, address + limits.state)
      length = exports.game_step(state.length, seat, move.length)
      if (length < 0) return { ok: false, reason: "rejected" }
    }
  } catch {
    return trap
  }
  if (length > limits.state) return { ok: false, reason: "output" }
  return { ok: true, output: memory().slice(address, address + length) }
}

/** A small deterministic generator, so a failure names the seed that reproduces it. */
export function makePrng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9
  const next = () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return s >>> 0
  }
  const range = n => (n <= 1 ? 0 : next() % n)
  const pick = items => items[range(items.length)]
  return { next, range, pick }
}

export function hexToBytes(hex) {
  const out = new Uint8Array((hex.length - 2) / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16)
  return out
}
