// Ahead-of-time compiler: a Tevm Games rule module (WebAssembly, game ABI 1) to EVM runtime code.
//
// The output is a "referee": a contract with no storage and no calls that answers the three
// operations of runtime/src/lib.rs `run` for the one module it was compiled from.
//
//   calldata  op u8 (0 initial, 1 step, 2 result) | seat u8 | stateLen u16 | state | move
//   return    the same bytes the pinned wasmi runtime returns
//   revert    one byte, the runtime's error: 2 input, 3 rejected, 4 trap, 5 output
//
// Each call is a new EVM frame, so it has a fresh memory and fresh globals like a fresh instance.
//
// Mirrored memory. WebAssembly is little endian and the EVM is big endian. Byte `a` of the
// module's memory lives at EVM offset `E - a`, so the 32-byte EVM word ending at `E - a` holds
// the little-endian integer at `a` in its low bytes. Loads need a mask, never a byte swap.
//
// Ceiling. EVM memory cost grows with the highest offset used, which here is the LOWEST module
// address used. `ceiling` is the end of the workspace and of the data segments. An access above
// it reverts as a trap although wasmi would allow it, so a referee may refuse more than wasmi.
// It must never accept something else. `ceiling: 131072` removes that restriction.
//
// Unsupported modules are a compile error: recursion, call_indirect, bulk memory, multi-value,
// floats, passive segments. The hub remains the only settlement path for those games.

const MEMORY = 131072
const STATE_MAX = 4096
const MOVE_MAX = 1024
const MAX_CODE = 24576

export class Unsupported extends Error {}
const refuse = text => { throw new Unsupported(text) }

const O = {
  STOP: 0x00, ADD: 0x01, MUL: 0x02, SUB: 0x03, DIV: 0x04, SDIV: 0x05, MOD: 0x06, SMOD: 0x07, SIGNEXTEND: 0x0b,
  LT: 0x10, GT: 0x11, SLT: 0x12, SGT: 0x13, EQ: 0x14, ISZERO: 0x15, AND: 0x16, OR: 0x17, XOR: 0x18, NOT: 0x19,
  BYTE: 0x1a, SHL: 0x1b, SHR: 0x1c, SAR: 0x1d, CALLDATALOAD: 0x35, CALLDATASIZE: 0x36, POP: 0x50, MLOAD: 0x51,
  MSTORE: 0x52, MSTORE8: 0x53, JUMP: 0x56, JUMPI: 0x57, MSIZE: 0x59, JUMPDEST: 0x5b, DUP1: 0x80, DUP2: 0x81,
  DUP3: 0x82, SWAP1: 0x90, SWAP2: 0x91, RETURN: 0xf3, REVERT: 0xfd,
}

// ------------------------------------------------------------------ module reader

function parse(bytes) {
  let at = 0
  const byte = () => at < bytes.length ? bytes[at++] : refuse("truncated module")
  const leb = (signed, bits) => {
    let value = 0n
    let shift = 0n
    for (;;) {
      const b = BigInt(byte())
      value |= (b & 127n) << shift
      shift += 7n
      if ((b & 128n) === 0n) {
        if (signed && (b & 64n)) value -= 1n << shift
        return signed ? BigInt.asUintN(bits, value) : value
      }
      if (shift > 70n) refuse("bad LEB128")
    }
  }
  const u32 = () => Number(leb(false, 32))
  const constant = () => {
    const op = byte()
    if (op !== 0x41 && op !== 0x42) refuse("constant expression 0x" + op.toString(16))
    const value = leb(true, op === 0x41 ? 32 : 64)
    if (byte() !== 0x0b) refuse("constant expression")
    return value
  }
  const module = { types: [], functions: [], globals: [], exports: {}, codes: [], data: [] }
  if (Buffer.from(bytes.subarray(0, 8)).toString("hex") !== "0061736d01000000") refuse("not a WebAssembly module")
  at = 8
  while (at < bytes.length) {
    const id = byte()
    const size = u32()
    const end = at + size
    if (end > bytes.length) refuse("truncated section")
    if (id === 1) for (let n = u32(); n--;) {
      if (byte() !== 0x60) refuse("type form")
      const params = Array.from({ length: u32() }, byte)
      const results = Array.from({ length: u32() }, byte)
      if (results.length > 1) refuse("multi-value")
      for (const type of [...params, ...results]) if (type !== 0x7f && type !== 0x7e) refuse("value type")
      module.types.push({ params, results })
    }
    else if (id === 2) { if (u32() !== 0) refuse("imports") }
    else if (id === 3) for (let n = u32(); n--;) module.functions.push(u32())
    else if (id === 5) {
      if (u32() !== 1 || byte() !== 1 || u32() !== 2 || u32() !== 2) refuse("memory is not exactly two pages")
      module.memory = true
    }
    else if (id === 6) for (let n = u32(); n--;) {
      const type = byte()
      if (type !== 0x7f && type !== 0x7e) refuse("global type")
      byte()
      module.globals.push({ value: constant() })
    }
    else if (id === 7) for (let n = u32(); n--;) {
      const length = u32()
      const name = Buffer.from(bytes.subarray(at, at + length)).toString()
      at += length
      module.exports[name] = { kind: byte(), index: u32() }
    }
    else if (id === 8) refuse("start function")
    else if (id === 10) for (let n = u32(); n--;) {
      const length = u32()
      const stop = at + length
      const locals = []
      for (let groups = u32(); groups--;) {
        const count = u32()
        const type = byte()
        if (type !== 0x7f && type !== 0x7e) refuse("local type")
        if (locals.length + count > 256) refuse("more than 256 locals")
        for (let i = 0; i < count; i++) locals.push(type)
      }
      module.codes.push({ locals, from: at, to: stop })
      at = stop
    }
    else if (id === 11) for (let n = u32(); n--;) {
      if (u32() !== 0) refuse("passive data segment")
      const offset = Number(constant())
      const length = u32()
      if (offset + length > MEMORY) refuse("data segment out of bounds")
      module.data.push({ offset, bytes: bytes.slice(at, at + length) })
      at += length
    }
    at = end
  }
  if (!module.memory) refuse("no memory")
  return { module, bytes }
}

// ---------------------------------------------------------------------- assembler

class Assembler {
  items = []
  labels = 0
  label() { return ++this.labels }
  op(...names) { for (const name of names) this.items.push({ bytes: [O[name] ?? refuse("opcode " + name)] }) }
  push(value) {
    let hex = BigInt(value).toString(16)
    if (hex === "0") { this.items.push({ bytes: [0x5f] }); return }
    if (hex.length % 2) hex = "0" + hex
    const data = Buffer.from(hex, "hex")
    this.items.push({ bytes: [0x5f + data.length, ...data] })
  }
  ref(label) { this.items.push({ ref: label }) }
  jump(label) { this.ref(label); this.op("JUMP") }
  jumpIf(label) { this.ref(label); this.op("JUMPI") }
  mark(label) { this.items.push({ mark: label }) }
  code() {
    const where = new Map()
    let at = 0
    for (const item of this.items) {
      if (item.mark) { where.set(item.mark, at); at += 1 }
      else at += item.ref ? 3 : item.bytes.length
    }
    if (at > MAX_CODE) refuse("compiled code is " + at + " bytes, above the EIP-170 limit")
    const out = []
    for (const item of this.items) {
      if (item.mark) out.push(O.JUMPDEST)
      else if (item.ref) out.push(0x61, where.get(item.ref) >> 8, where.get(item.ref) & 255)
      else out.push(...item.bytes)
    }
    return Uint8Array.from(out)
  }
}

const LOADS = {
  0x28: [4, 0, 32], 0x29: [8, 0, 64], 0x2c: [1, 1, 32], 0x2d: [1, 0, 32], 0x2e: [2, 1, 32], 0x2f: [2, 0, 32],
  0x30: [1, 1, 64], 0x31: [1, 0, 64], 0x32: [2, 1, 64], 0x33: [2, 0, 64], 0x34: [4, 1, 64], 0x35: [4, 0, 64],
}
const STORES = { 0x36: 4, 0x37: 8, 0x3a: 1, 0x3b: 2, 0x3c: 1, 0x3d: 2, 0x3e: 4 }
const maskOf = bits => (1n << BigInt(bits)) - 1n

/** The address `game_buffer()` returns, read from its body. The compiled code checks it again on every call. */
function workspace(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {})
  if (instance.exports.game_abi() !== 1) refuse("unknown game ABI")
  const base = instance.exports.game_buffer()
  if (base < 0 || base > MEMORY - STATE_MAX - MOVE_MAX) refuse("workspace is outside memory")
  return base
}

/** Compiles module bytes. Deterministic: the same bytes and options give the same code. */
export function compile(input, options = {}) {
  const { module, bytes } = parse(Uint8Array.from(input))
  if (!WebAssembly.validate(bytes)) refuse("invalid module")
  const base = workspace(bytes)
  const ceiling = options.ceiling ??
    Math.max(base + STATE_MAX + MOVE_MAX, ...module.data.map(segment => segment.offset + segment.bytes.length))
  if (ceiling > MEMORY) refuse("ceiling")

  // EVM memory: scratch words, globals, one static frame per function, then the mirrored memory.
  let slots = 4
  const slot = () => 32 * slots++
  const LEN = 0, INDEX = 32, SOURCE = 64, TARGET = 96
  const globals = module.globals.map(slot)
  const frames = module.codes.map((code, index) => {
    const type = module.types[module.functions[index]]
    return { type, locals: [...type.params, ...code.locals].map(slot), back: slot(), entry: 0, calls: new Set() }
  })
  const E = 32 * slots + 31 + ceiling - 1

  const asm = new Assembler()
  const trap = asm.label()
  const swap = asm.label()
  const copyIn = asm.label()
  const fail = Object.fromEntries([2, 3, 5].map(code => [code, asm.label()]))
  for (const frame of frames) frame.entry = asm.label()
  const get = at => { asm.push(at); asm.op("MLOAD") }
  const put = at => { asm.push(at); asm.op("MSTORE") }
  const mask = bits => { asm.push(maskOf(bits)); asm.op("AND") }
  const call = index => {
    const back = asm.label()
    asm.ref(back)
    asm.jump(frames[index].entry)
    asm.mark(back)
  }
  const exported = name => {
    const entry = module.exports[name]
    if (!entry || entry.kind !== 0) refuse("missing export " + name)
    return entry.index
  }

  // ---------------------------------------------------------------- entry

  // Data segments, as mirrored words that already contain every overlapping segment.
  const image = new Map()
  for (const segment of module.data) segment.bytes.forEach((value, index) => image.set(E - segment.offset - index, value))
  const words = new Map()
  for (const [at, value] of image) {
    const word = at - at % 32
    words.set(word, (words.get(word) ?? 0n) | BigInt(value) << BigInt(8 * (31 - at % 32)))
  }
  for (const [at, value] of [...words].sort((a, b) => a[0] - b[0])) if (value) { asm.push(value); put(at) }
  module.globals.forEach((global, index) => { if (global.value) { asm.push(global.value); put(globals[index]) } })

  const isInitial = asm.label()
  const isResult = asm.label()
  const output = asm.label()
  const header = () => { asm.push(0); asm.op("CALLDATALOAD") }

  // Bounds of the input, as in runtime/src/lib.rs.
  asm.push(4); asm.op("CALLDATASIZE", "LT"); asm.jumpIf(fail[2])
  header(); asm.push(224); asm.op("SHR"); mask(16); asm.op("DUP1"); put(LEN)
  asm.op("DUP1"); asm.push(STATE_MAX); asm.op("LT"); asm.jumpIf(fail[2])
  asm.push(4); asm.op("ADD")                                   // where the move starts
  asm.op("DUP1", "CALLDATASIZE", "LT"); asm.jumpIf(fail[2])
  asm.op("CALLDATASIZE", "SUB")                                // move length
  asm.op("DUP1"); asm.push(MOVE_MAX); asm.op("LT"); asm.jumpIf(fail[2])

  call(exported("game_abi")); asm.push(1); asm.op("EQ", "ISZERO"); asm.jumpIf(trap)
  call(exported("game_buffer")); asm.push(base); asm.op("EQ", "ISZERO"); asm.jumpIf(trap)

  header(); asm.push(0); asm.op("BYTE")                        // op
  asm.op("DUP1", "ISZERO"); asm.jumpIf(isInitial)
  asm.op("DUP1"); asm.push(2); asm.op("LT"); asm.jumpIf(fail[2])
  { // the state goes in for both step and result
    const back = asm.label()
    asm.ref(back); asm.push(base); asm.push(4); get(LEN); asm.jump(copyIn); asm.mark(back)
  }
  asm.push(2); asm.op("EQ"); asm.jumpIf(isResult)
  { // stack: move length
    const back = asm.label()
    asm.ref(back); asm.push(base + STATE_MAX); get(LEN); asm.push(4); asm.op("ADD")
    asm.op("DUP1", "CALLDATASIZE", "SUB"); asm.jump(copyIn); asm.mark(back)
  }
  get(LEN); asm.op("SWAP1"); header(); asm.push(1); asm.op("BYTE", "SWAP1")
  call(exported("game_step"))
  asm.op("DUP1"); asm.push(31); asm.op("SHR"); asm.jumpIf(fail[3])
  asm.jump(output)

  asm.mark(isInitial)
  asm.op("POP", "POP")
  call(exported("game_initial"))
  asm.mark(output)
  asm.op("DUP1"); asm.push(STATE_MAX); asm.op("LT"); asm.jumpIf(fail[5])
  { // stack: length. Un-mirror the state into untouched memory and return it.
    const loop = asm.label()
    const done = asm.label()
    get(E - 31 - base); asm.op("POP", "MSIZE"); put(TARGET); asm.push(0)
    asm.mark(loop)                                             // length, index
    asm.op("DUP2", "DUP2", "LT", "ISZERO"); asm.jumpIf(done)
    const back = asm.label()
    asm.ref(back)
    asm.op("DUP2"); asm.push(E - 31 - base); asm.op("SUB", "MLOAD"); asm.jump(swap); asm.mark(back)
    asm.op("DUP2"); get(TARGET); asm.op("ADD", "MSTORE")
    asm.push(32); asm.op("ADD"); asm.jump(loop)
    asm.mark(done)
    asm.op("POP"); get(TARGET); asm.op("RETURN")
  }

  asm.mark(isResult)
  asm.op("POP"); get(LEN)
  call(exported("game_result"))
  asm.op("DUP1"); asm.push(31); asm.op("SHR"); asm.jumpIf(fail[3])
  asm.op("DUP1"); asm.push(3); asm.op("LT"); asm.jumpIf(fail[5])
  asm.push(0); asm.op("MSTORE8"); asm.push(1); asm.push(0); asm.op("RETURN")

  for (const [code, label] of [[4, trap], ...Object.entries(fail)]) {
    asm.mark(label); asm.push(code); asm.push(0); asm.op("MSTORE8"); asm.push(1); asm.push(0); asm.op("REVERT")
  }

  // back, word -> the word with its 32 bytes reversed
  asm.mark(swap)
  for (const shift of [8, 16, 32, 64]) {
    let lane = 0n
    for (let at = 0; at < 256; at += 2 * shift) lane |= maskOf(shift) << BigInt(at)
    asm.op("DUP1"); asm.push(shift); asm.op("SHR"); asm.push(lane); asm.op("AND", "SWAP1")
    asm.push(lane); asm.op("AND"); asm.push(shift); asm.op("SHL", "OR")
  }
  asm.op("DUP1"); asm.push(128); asm.op("SHR", "SWAP1"); asm.push(128); asm.op("SHL", "OR", "SWAP1", "JUMP")

  { // back, module address, calldata offset, length ->
    const loop = asm.label()
    const done = asm.label()
    asm.mark(copyIn); put(INDEX); put(SOURCE)
    asm.push(E - 31); asm.op("SUB"); put(TARGET)               // EVM offset of the first mirrored word
    asm.mark(loop); get(INDEX); asm.op("ISZERO"); asm.jumpIf(done)
    // count = min(32, left)
    const whole = asm.label()
    get(SOURCE); asm.op("CALLDATALOAD")
    asm.push(31); get(INDEX); asm.op("GT"); asm.jumpIf(whole)
    // The last word keeps the memory above it: word = (old >> 8n << 8n) | (reversed & (2^8n - 1))
    { const back = asm.label(); asm.ref(back); asm.op("SWAP1"); asm.jump(swap); asm.mark(back) }
    asm.push(1); asm.push(1); get(INDEX); asm.push(3); asm.op("SHL", "SHL", "SUB", "AND")
    get(TARGET); asm.op("MLOAD"); get(INDEX); asm.push(3); asm.op("SHL")
    asm.op("SWAP1", "DUP2", "SHR", "SWAP1", "SHL", "OR"); get(TARGET); asm.op("MSTORE")
    asm.jump(done)
    asm.mark(whole)
    { const back = asm.label(); asm.ref(back); asm.op("SWAP1"); asm.jump(swap); asm.mark(back) }
    get(TARGET); asm.op("MSTORE")
    asm.push(32); get(SOURCE); asm.op("ADD"); put(SOURCE)
    asm.push(32); get(TARGET); asm.op("SUB"); put(TARGET)
    asm.push(32); get(INDEX); asm.op("SUB"); put(INDEX)
    asm.jump(loop)
    asm.mark(done); asm.op("JUMP")
  }

  // ------------------------------------------------------------- functions

  const popcount = bits => { // x -> popcount(x), x < 2^bits
    const lanes = width => { let m = 0n; for (let i = 0; i < bits; i += 2 * width) m |= maskOf(width) << BigInt(i); return m }
    for (const width of [1, 2, 4, 8, 16, 32]) {
      if (width >= bits) break
      asm.op("DUP1"); asm.push(width); asm.op("SHR"); asm.push(lanes(width)); asm.op("AND", "SWAP1")
      asm.push(lanes(width)); asm.op("AND", "ADD")
    }
  }
  const sext = bits => { asm.push(bits / 8 - 1); asm.op("SIGNEXTEND") }

  // Operators of one width. `n` is the opcode's position in the i32 block; i64 has the same order.
  const compare = (n, bits) => { // 0 eqz 1 eq 2 ne 3 lt_s 4 lt_u 5 gt_s 6 gt_u 7 le_s 8 le_u 9 ge_s 10 ge_u; a, b on top
    if (n === 0) return asm.op("ISZERO"), 0
    if (n === 1) asm.op("EQ")
    else if (n === 2) asm.op("EQ", "ISZERO")
    else if (n % 2 === 0) asm.op(...{ 4: ["GT"], 6: ["LT"], 8: ["LT", "ISZERO"], 10: ["GT", "ISZERO"] }[n])
    else {
      sext(bits); asm.op("SWAP1"); sext(bits)                  // b, a on top
      asm.op(...{ 3: ["SLT"], 5: ["SGT"], 7: ["SGT", "ISZERO"], 9: ["SLT", "ISZERO"] }[n])
    }
    return -1
  }
  const arithmetic = (n, bits) => { // clz ctz popcnt add sub mul div_s div_u rem_s rem_u and or xor shl shr_s shr_u rotl rotr
    const nonzero = () => { asm.op("DUP1", "ISZERO"); asm.jumpIf(trap) }
    switch (n) {
      case 0:
        for (const by of [1, 2, 4, 8, 16, 32]) if (by < bits) { asm.op("DUP1"); asm.push(by); asm.op("SHR", "OR") }
        popcount(bits); asm.push(bits); asm.op("SUB"); return 0
      case 1: // popcount((x & -x) - 1), and x = 0 gives all ones
        asm.op("DUP1"); asm.push(0); asm.op("SUB", "AND"); asm.push(1); asm.op("SWAP1", "SUB"); mask(bits); popcount(bits); return 0
      case 2: popcount(bits); return 0
      case 3: asm.op("ADD"); mask(bits); return -1
      case 4: asm.op("SWAP1", "SUB"); mask(bits); return -1
      case 5: asm.op("MUL"); mask(bits); return -1
      case 6: // the only quotient that does not fit is -2^(bits-1) / -1 = 2^(bits-1)
        nonzero(); sext(bits); asm.op("SWAP1"); sext(bits); asm.op("SDIV", "DUP1"); asm.push(1n << BigInt(bits - 1)); asm.op("EQ"); asm.jumpIf(trap)
        mask(bits); return -1
      case 7: nonzero(); asm.op("SWAP1", "DIV"); return -1
      case 8: nonzero(); sext(bits); asm.op("SWAP1"); sext(bits); asm.op("SMOD"); mask(bits); return -1
      case 9: nonzero(); asm.op("SWAP1", "MOD"); return -1
      case 10: asm.op("AND"); return -1
      case 11: asm.op("OR"); return -1
      case 12: asm.op("XOR"); return -1
      case 13: asm.push(bits - 1); asm.op("AND", "SHL"); mask(bits); return -1
      case 14: asm.push(bits - 1); asm.op("AND", "SWAP1"); sext(bits); asm.op("SWAP1", "SAR"); mask(bits); return -1
      case 15: asm.push(bits - 1); asm.op("AND", "SHR"); return -1
      case 16: case 17: // rotate inside a doubled value
        asm.push(bits - 1); asm.op("AND", "SWAP1", "DUP1"); asm.push(bits); asm.op("SHL", "OR", "SWAP1")
        if (n === 16) { asm.push(bits); asm.op("SUB") }
        asm.op("SHR"); mask(bits); return -1
    }
  }

  module.codes.forEach((code, index) => {
    const frame = frames[index]
    let at = code.from
    const byte = () => bytes[at++]
    const leb = (signed, bits) => {
      let value = 0n
      for (let shift = 0n; ; ) {
        const b = BigInt(byte())
        value |= (b & 127n) << shift
        shift += 7n
        if (b & 128n) continue
        if (signed && (b & 64n)) value -= 1n << shift
        return signed ? BigInt.asUintN(bits, value) : Number(value)
      }
    }
    const blockResults = () => {
      const type = byte()
      if (type === 0x40) return 0
      if (type === 0x7f || type === 0x7e) return 1
      return refuse("block type")
    }
    const address = (size, from = E - 31) => { // module address on top -> checked EVM offset of the word that ends at it
      leb(false)
      const offset = leb(false)
      if (offset) { asm.push(offset); asm.op("ADD") }
      if (size > ceiling) refuse("ceiling")
      asm.op("DUP1"); asm.push(ceiling - size); asm.op("LT"); asm.jumpIf(trap)
      asm.push(from); asm.op("SUB")
    }

    asm.mark(frame.entry)
    put(frame.back)
    for (let i = frame.type.params.length; i--;) put(frame.locals[i])
    for (let i = frame.type.params.length; i < frame.locals.length; i++) { asm.push(0); put(frame.locals[i]) }

    // `height` is the operand stack depth. Every branch target knows its depth at compile time.
    let height = 0
    let dead = 0                                               // > 0: inside unreachable code, nested this deep
    const blocks = [{ kind: "function", height: 0, results: frame.type.results.length, end: asm.label() }]
    const finish = () => { dead = 1 }
    const unwind = target => {
      const keep = target.kind === "loop" ? 0 : target.results
      for (let extra = height - keep - target.height; extra > 0; extra--) asm.op(...(keep ? ["SWAP1", "POP"] : ["POP"]))
    }
    const branch = depth => {
      const target = blocks[blocks.length - 1 - depth]
      unwind(target)
      asm.jump(target.kind === "loop" ? target.start : target.end)
    }
    const flat = depth => {
      const target = blocks[blocks.length - 1 - depth]
      return height === (target.kind === "loop" ? 0 : target.results) + target.height
    }

    while (blocks.length) {
      if (at >= code.to) refuse("function body")
      const op = byte()

      if (dead) { // skip, but follow the nesting
        if (op === 0x02 || op === 0x03 || op === 0x04) { blockResults(); dead++; continue }
        if (op === 0x0b || (op === 0x05 && dead === 1)) {
          if (--dead > 0) continue
          const block = blocks[blocks.length - 1]
          height = block.height + block.results
        } else { skip(op); continue }
      }

      if (op === 0x0b) {
        const block = blocks.pop()
        if (block.otherwise) asm.mark(block.otherwise)
        asm.mark(block.end)
        height = block.height + block.results
        continue
      }
      if (op === 0x05) {
        const block = blocks[blocks.length - 1]
        asm.jump(block.end)
        asm.mark(block.otherwise)
        block.otherwise = 0
        height = block.height
        continue
      }
      if (op === 0x00) { asm.jump(trap); finish(); continue }
      if (op === 0x01) continue
      if (op === 0x02) { blocks.push({ kind: "block", results: blockResults(), height, end: asm.label() }); continue }
      if (op === 0x03) {
        const block = { kind: "loop", results: blockResults(), height, end: asm.label(), start: asm.label() }
        blocks.push(block)
        asm.mark(block.start)
        continue
      }
      if (op === 0x04) {
        const results = blockResults()
        height--
        const block = { kind: "if", results, height, end: asm.label(), otherwise: asm.label() }
        blocks.push(block)
        asm.op("ISZERO"); asm.jumpIf(block.otherwise)
        continue
      }
      if (op === 0x0c) { branch(leb(false)); finish(); continue }
      if (op === 0x0d) {
        const depth = leb(false)
        height--
        if (flat(depth)) {
          const target = blocks[blocks.length - 1 - depth]
          asm.jumpIf(target.kind === "loop" ? target.start : target.end)
        } else {
          const stay = asm.label()
          asm.op("ISZERO"); asm.jumpIf(stay); branch(depth); asm.mark(stay)
        }
        continue
      }
      if (op === 0x0e) {
        const depths = Array.from({ length: leb(false) }, () => leb(false))
        const otherwise = leb(false)
        height--
        const cases = depths.map((depth, value) => ({ depth, value, label: asm.label() })).filter(item => item.depth !== otherwise)
        for (const item of cases) { asm.op("DUP1"); asm.push(item.value); asm.op("EQ"); asm.jumpIf(item.label) }
        asm.op("POP"); branch(otherwise)
        for (const item of cases) { asm.mark(item.label); asm.op("POP"); branch(item.depth) }
        finish()
        continue
      }
      if (op === 0x0f) { branch(blocks.length - 1); finish(); continue }
      if (op === 0x10) {
        const callee = leb(false)
        frame.calls.add(callee)
        call(callee)
        height += frames[callee].type.results.length - frames[callee].type.params.length
        continue
      }
      if (op === 0x1a) { asm.op("POP"); height--; continue }
      if (op === 0x1b) { // a, b, c -> c ? a : b
        const first = asm.label()
        asm.jumpIf(first); asm.op("SWAP1"); asm.mark(first); asm.op("POP")
        height -= 2
        continue
      }
      if (op === 0x20) { get(frame.locals[leb(false)]); height++; continue }
      if (op === 0x21) { put(frame.locals[leb(false)]); height--; continue }
      if (op === 0x22) { asm.op("DUP1"); put(frame.locals[leb(false)]); continue }
      if (op === 0x23) { get(globals[leb(false)]); height++; continue }
      if (op === 0x24) { put(globals[leb(false)]); height--; continue }
      if (LOADS[op]) {
        const [size, signed, bits] = LOADS[op]
        address(size)
        asm.op("MLOAD")
        if (signed) { sext(size * 8); mask(bits) } else mask(size * 8)
        continue
      }
      if (STORES[op]) {
        const size = STORES[op]
        asm.op("SWAP1"); address(size, size === 1 ? E : E - 31) // value, offset
        if (size === 1) asm.op("MSTORE8")
        else {
          asm.op("DUP1", "MLOAD"); asm.push(size * 8); asm.op("SHR"); asm.push(size * 8); asm.op("SHL")
          asm.op("DUP3"); mask(size * 8); asm.op("OR", "SWAP1", "MSTORE", "POP")
        }
        height -= 2
        continue
      }
      if (op === 0x3f) { byte(); asm.push(2); height++; continue }
      if (op === 0x40) { // the memory is fixed: 2 for a growth of 0, else -1
        byte()
        const zero = asm.label()
        const done = asm.label()
        asm.op("ISZERO"); asm.jumpIf(zero); asm.push(maskOf(32)); asm.jump(done); asm.mark(zero); asm.push(2); asm.mark(done)
        continue
      }
      if (op === 0x41) { asm.push(leb(true, 32)); height++; continue }
      if (op === 0x42) { asm.push(leb(true, 64)); height++; continue }
      if (op >= 0x45 && op <= 0x4f) { height += compare(op - 0x45, 32); continue }
      if (op >= 0x50 && op <= 0x5a) { height += compare(op - 0x50, 64); continue }
      if (op >= 0x67 && op <= 0x78) { height += arithmetic(op - 0x67, 32); continue }
      if (op >= 0x79 && op <= 0x8a) { height += arithmetic(op - 0x79, 64); continue }
      if (op === 0xa7) { mask(32); continue }
      if (op === 0xac) { sext(32); mask(64); continue }
      if (op === 0xad) continue
      if (op >= 0xc0 && op <= 0xc4) {
        sext([8, 16, 8, 16, 32][op - 0xc0]); mask(op < 0xc2 ? 32 : 64)
        continue
      }
      refuse("operator 0x" + op.toString(16))
    }
    get(frame.back); asm.op("JUMP")

    // Skips the immediates of an operator in unreachable code.
    function skip(op) {
      if (op === 0x0e) { for (let n = leb(false) + 1; n--;) leb(false) }
      else if ([0x0c, 0x0d, 0x10, 0x20, 0x21, 0x22, 0x23, 0x24, 0x3f, 0x40].includes(op)) leb(false)
      else if (LOADS[op] || STORES[op]) { leb(false); leb(false) }
      else if (op === 0x41) leb(true, 32)
      else if (op === 0x42) leb(true, 64)
      else if (op === 0x11 || op >= 0xfc) refuse("operator 0x" + op.toString(16))
    }
  })

  // Frames are static, so a function may not be active twice.
  const state = new Map()
  const visit = index => {
    if (state.get(index) === 1) refuse("recursion")
    if (state.get(index)) return
    state.set(index, 1)
    frames[index].calls.forEach(visit)
    state.set(index, 2)
  }
  frames.forEach((_, index) => visit(index))

  return { code: asm.code(), base, ceiling }
}

/** Creation code that deploys `code` unchanged. */
export function creation(code) {
  // PUSH2 length, DUP1, PUSH1 10, PUSH0, CODECOPY, PUSH0, RETURN
  return Uint8Array.from([0x61, code.length >> 8, code.length & 255, 0x80, 0x60, 10, 0x5f, 0x39, 0x5f, 0xf3, ...code])
}

/** Calldata of one referee operation. */
export function request(op, state = [], seat = 0, move = []) {
  return Uint8Array.from([op, seat, state.length >> 8, state.length & 255, ...state, ...move])
}
