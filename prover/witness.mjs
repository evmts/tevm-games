// Deterministic witness encoder for the SP1 settlement guest.
// Dependency-free: runs in Node, Workers and browsers. The layout is documented in
// guest/src/lib.rs and must stay byte-identical to `encode` there.
//
// CLI: node prover/witness.mjs <match.json> <game.wasm> <witness.bin>
//   match.json = { "opening": Opening, "events": WireEvent[] }

export const MAGIC = "TGW1"
export const HEADER_LEN = 245
export const MAX_MODULE_BYTES = 64 * 1024
export const MAX_MOVE_BYTES = 1024
export const PUBLIC_VALUES_LEN = 160

const U64_MAX = (1n << 64n) - 1n
const U256_MAX = (1n << 256n) - 1n

function fail(field, reason) {
  throw new Error(`witness: ${field} ${reason}`)
}

/** Strict hex of an exact byte length (or any length when `size` is undefined). */
export function bytesOf(value, field, size) {
  if (value instanceof Uint8Array) {
    if (size !== undefined && value.length !== size) fail(field, `must be ${size} bytes`)
    return value
  }
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) fail(field, "must be 0x hex")
  const out = new Uint8Array((value.length - 2) / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(2 + i * 2, 4 + i * 2), 16)
  if (size !== undefined && out.length !== size) fail(field, `must be ${size} bytes`)
  return out
}

export function hexOf(bytes) {
  let out = "0x"
  for (const b of bytes) out += b.toString(16).padStart(2, "0")
  return out
}

/** Accepts a bigint, a safe non-negative integer, a decimal string or a 0x string. */
function uintOf(value, field, max) {
  let n
  if (typeof value === "bigint") n = value
  else if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value)
  else if (typeof value === "string" && /^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) n = BigInt(value)
  else fail(field, "must be an unsigned integer")
  if (n < 0n || n > max) fail(field, "is out of range")
  return n
}

function bigEndian(n, size) {
  const out = new Uint8Array(size)
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn)
    n >>= 8n
  }
  return out
}

function small(n, size) {
  return bigEndian(BigInt(n), size)
}

/**
 * @param {object} input
 * @param {object} input.opening  Fields of GameLobby._openingHash, read from confirmed Base state:
 *   chainId, lobby, gameId, rules, settingsHash, mode (0|1), verifier, feePerSeat, hub,
 *   seats [seat0, seat1], openedAt, settleDeadline.
 *   rulesCodeHash and initialStateHash are not inputs: the guest derives both from `module`.
 * @param {Uint8Array} input.module  The game's Wasm module bytes.
 * @param {Array} input.events  Relay WireEvents in turn order: { turn?, previous?, seat, data,
 *   stateHash?, result?, signature }. Only seat, data and signature are encoded. The guest
 *   recomputes turn, previous, stateHash and result, and the signature covers them.
 * @returns {Uint8Array}
 */
export function encodeWitness({ opening, module, events }) {
  if (typeof opening !== "object" || opening === null) fail("opening", "is required")
  if (!(module instanceof Uint8Array)) fail("module", "must be a Uint8Array")
  if (module.length === 0 || module.length > MAX_MODULE_BYTES) fail("module", `must be 1..${MAX_MODULE_BYTES} bytes`)
  if (!Array.isArray(events) || events.length === 0) fail("events", "must be a non-empty array")
  if (events.length > 0xffffffff) fail("events", "has too many entries")
  if (!Array.isArray(opening.seats) || opening.seats.length !== 2) fail("opening.seats", "must hold two addresses")
  if (opening.mode !== 0 && opening.mode !== 1) fail("opening.mode", "must be 0 or 1")

  const parts = [
    new TextEncoder().encode(MAGIC),
    bigEndian(uintOf(opening.chainId, "opening.chainId", U64_MAX), 8),
    bytesOf(opening.lobby, "opening.lobby", 20),
    bigEndian(uintOf(opening.gameId, "opening.gameId", U256_MAX), 32),
    bytesOf(opening.rules, "opening.rules", 20),
    bytesOf(opening.settingsHash, "opening.settingsHash", 32),
    small(opening.mode, 1),
    bytesOf(opening.verifier, "opening.verifier", 20),
    bigEndian(uintOf(opening.feePerSeat, "opening.feePerSeat", U256_MAX), 32),
    bytesOf(opening.hub, "opening.hub", 20),
    bytesOf(opening.seats[0], "opening.seats[0]", 20),
    bytesOf(opening.seats[1], "opening.seats[1]", 20),
    bigEndian(uintOf(opening.openedAt, "opening.openedAt", U64_MAX), 8),
    bigEndian(uintOf(opening.settleDeadline, "opening.settleDeadline", U64_MAX), 8),
    small(module.length, 4),
    module,
    small(events.length, 4)
  ]

  events.forEach((event, index) => {
    const name = `events[${index}]`
    if (typeof event !== "object" || event === null) fail(name, "must be an object")
    if (event.turn !== undefined && event.turn !== index + 1) fail(`${name}.turn`, `must be ${index + 1}`)
    if (event.seat !== 0 && event.seat !== 1) fail(`${name}.seat`, "must be 0 or 1")
    const data = bytesOf(event.data, `${name}.data`)
    if (data.length > MAX_MOVE_BYTES) fail(`${name}.data`, `must be at most ${MAX_MOVE_BYTES} bytes`)
    const signature = bytesOf(event.signature, `${name}.signature`, 65)
    const v = signature[64]
    if (v !== 0 && v !== 1 && v !== 27 && v !== 28) fail(`${name}.signature`, "has an invalid v")
    parts.push(small(event.seat, 1), small(data.length, 2), data, signature)
  })

  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Inverse of `encodeWitness`. Rejects trailing bytes. All hashes and addresses are lower-case hex. */
export function decodeWitness(bytes) {
  let offset = 0
  const take = n => {
    if (offset + n > bytes.length) fail("buffer", "is truncated")
    const out = bytes.subarray(offset, offset + n)
    offset += n
    return out
  }
  const uint = n => take(n).reduce((acc, b) => (acc << 8n) | BigInt(b), 0n)
  if (new TextDecoder().decode(take(4)) !== MAGIC) fail("magic", "is wrong")
  const opening = {
    chainId: uint(8),
    lobby: hexOf(take(20)),
    gameId: uint(32),
    rules: hexOf(take(20)),
    settingsHash: hexOf(take(32)),
    mode: Number(uint(1)),
    verifier: hexOf(take(20)),
    feePerSeat: uint(32),
    hub: hexOf(take(20)),
    seats: [hexOf(take(20)), hexOf(take(20))],
    openedAt: uint(8),
    settleDeadline: uint(8)
  }
  if (opening.mode > 1) fail("opening.mode", "must be 0 or 1")
  const moduleLength = Number(uint(4))
  if (moduleLength === 0 || moduleLength > MAX_MODULE_BYTES) fail("module", `must be 1..${MAX_MODULE_BYTES} bytes`)
  const module = take(moduleLength).slice()
  const count = Number(uint(4))
  if (count === 0) fail("events", "must be a non-empty array")
  const events = []
  for (let i = 0; i < count; i++) {
    const seat = Number(uint(1))
    if (seat > 1) fail(`events[${i}].seat`, "must be 0 or 1")
    const length = Number(uint(2))
    if (length > MAX_MOVE_BYTES) fail(`events[${i}].data`, `must be at most ${MAX_MOVE_BYTES} bytes`)
    events.push({ turn: i + 1, seat, data: hexOf(take(length)), signature: hexOf(take(65)) })
  }
  if (offset !== bytes.length) fail("buffer", "has trailing bytes")
  return { opening, module, events }
}

/** Splits the guest's 160 committed bytes into the `GameLobby.Claim` fields plus the opening hash. */
export function decodePublicValues(value) {
  const bytes = bytesOf(value, "publicValues", PUBLIC_VALUES_LEN)
  const word = i => bytes.subarray(i * 32, i * 32 + 32)
  const uint = (i, size) => {
    const w = word(i)
    if (w.subarray(0, 32 - size).some(b => b !== 0)) fail("publicValues", "has a non-canonical integer")
    return w.subarray(32 - size).reduce((acc, b) => (acc << 8n) | BigInt(b), 0n)
  }
  return {
    openingHash: hexOf(word(0)),
    eventStreamCommitment: hexOf(word(1)),
    eventCount: uint(2, 8),
    finalStateHash: hexOf(word(3)),
    result: Number(uint(4, 1))
  }
}

const cli = typeof process !== "undefined" && Array.isArray(process.argv) && process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
if (cli) {
  const [input, wasm, output] = process.argv.slice(2)
  if (!input || !wasm || !output) {
    console.error("usage: node prover/witness.mjs <match.json> <game.wasm> <witness.bin>")
    process.exit(2)
  }
  const { readFileSync, writeFileSync } = await import("node:fs")
  try {
    const match = JSON.parse(readFileSync(input, "utf8"))
    const witness = encodeWitness({
      opening: match.opening,
      module: new Uint8Array(readFileSync(wasm)),
      events: match.events
    })
    writeFileSync(output, witness)
    console.log(`${output}: ${witness.length} bytes, ${match.events.length} events`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
