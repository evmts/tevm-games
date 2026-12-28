#!/usr/bin/env node
/**
 * Replay a free match without trusting the arcade.
 *
 *   node replay.mjs match.json          a saved record, which carries its own rules
 *   node replay.mjs <link or text>      a replay link, with --module game.wasm for its rules
 *
 * This file imports nothing but Node. It shares no code with the arcade: it has its own Keccak-256,
 * its own secp256k1 recovery and runs the rules in Node's WebAssembly engine instead of the
 * arcade's interpreter. Exit status: 0 the match replays, 1 it does not, 2 wrong usage.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const FORMAT = "tevm-games.match.v1"
const MASK = (1n << 64n) - 1n

// ---- Bytes ------------------------------------------------------------------

const hexOf = bytes => "0x" + Buffer.from(bytes).toString("hex")
const refuse = reason => { throw new Error(reason) }
function bytesOf(hex, length) {
  if (typeof hex !== "string" || !/^0x(?:[0-9a-f]{2})*$/.test(hex)) refuse("Expected lower-case hex.")
  const bytes = Buffer.from(hex.slice(2), "hex")
  if (length !== undefined && bytes.length !== length) refuse(`Expected ${length} bytes, found ${bytes.length}.`)
  return bytes
}
const word = value => Buffer.from(BigInt(value).toString(16).padStart(64, "0"), "hex")
const left = bytes => Buffer.concat([Buffer.alloc(32 - bytes.length), bytes])

// ---- Keccak-256 (FIPS 202 permutation, original 0x01 padding) ------------------

const ROUNDS = []
const TURNS = []
{
  let lfsr = 1
  for (let round = 0; round < 24; round++) {
    let constant = 0n
    for (let bit = 0; bit < 7; bit++) {
      if (lfsr & 1) constant |= 1n << BigInt((1 << bit) - 1)
      lfsr = lfsr & 0x80 ? ((lfsr << 1) ^ 0x171) & 0xff : lfsr << 1
    }
    ROUNDS.push(constant)
  }
  let x = 1, y = 0
  for (let step = 0; step < 24; step++) {
    TURNS.push([x + 5 * y, BigInt(((step + 1) * (step + 2) / 2) % 64)]);
    [x, y] = [y, (2 * x + 3 * y) % 5]
  }
}
const rotate = (value, by) => ((value << by) | (value >> (64n - by))) & MASK

export function keccak256(input) {
  const rate = 136
  const padded = Buffer.alloc((Math.floor(input.length / rate) + 1) * rate)
  padded.set(input)
  padded[input.length] ^= 0x01
  padded[padded.length - 1] ^= 0x80
  const lanes = Array(25).fill(0n)
  for (let block = 0; block < padded.length; block += rate) {
    for (let lane = 0; lane < rate / 8; lane++) lanes[lane] ^= padded.readBigUInt64LE(block + lane * 8)
    for (const constant of ROUNDS) {
      const column = [0, 1, 2, 3, 4].map(x => lanes[x] ^ lanes[x + 5] ^ lanes[x + 10] ^ lanes[x + 15] ^ lanes[x + 20])
      for (let x = 0; x < 5; x++) {
        const mix = column[(x + 4) % 5] ^ rotate(column[(x + 1) % 5], 1n)
        for (let y = 0; y < 25; y += 5) lanes[x + y] ^= mix
      }
      const moved = Array(25)
      moved[0] = lanes[0]
      for (const [from, by] of TURNS) {
        const x = from % 5, y = Math.floor(from / 5)
        moved[y + 5 * ((2 * x + 3 * y) % 5)] = by === 0n ? lanes[from] : rotate(lanes[from], by)
      }
      for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) {
        lanes[y + x] = moved[y + x] ^ (~moved[y + (x + 1) % 5] & MASK & moved[y + (x + 2) % 5])
      }
      lanes[0] ^= constant
    }
  }
  const out = Buffer.alloc(32)
  for (let lane = 0; lane < 4; lane++) out.writeBigUInt64LE(lanes[lane], lane * 8)
  return out
}

// ---- secp256k1 public key recovery ----------------------------------------------

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n]
const mod = (value, by) => ((value % by) + by) % by
function power(base, exponent, by) {
  let result = 1n
  for (base = mod(base, by); exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = result * base % by
    base = base * base % by
  }
  return result
}
const inverse = (value, by) => power(value, by - 2n, by)
// `null` is the point at infinity.
function add(a, b) {
  if (a === null) return b
  if (b === null) return a
  if (a[0] === b[0] && mod(a[1] + b[1], P) === 0n) return null
  const slope = a[0] === b[0]
    ? 3n * a[0] * a[0] * inverse(2n * a[1], P)
    : (b[1] - a[1]) * inverse(b[0] - a[0], P)
  const x = mod(slope * slope - a[0] - b[0], P)
  return [x, mod(slope * (a[0] - x) - a[1], P)]
}
function multiply(point, by) {
  let result = null
  for (; by > 0n; by >>= 1n) {
    if (by & 1n) result = add(result, point)
    point = add(point, point)
  }
  return result
}

/** The address that signed `digest`, or null when the signature recovers no key. */
export function recover(digest, signature) {
  const r = BigInt(hexOf(signature.subarray(0, 32))), s = BigInt(hexOf(signature.subarray(32, 64)))
  const parity = signature[64] >= 27 ? signature[64] - 27 : signature[64]
  if (r === 0n || r >= N || s === 0n || s > N / 2n || parity > 1) return null
  const square = mod(r * r * r + 7n, P)
  let y = power(square, (P + 1n) / 4n, P)
  if (y * y % P !== square) return null
  if (Number(y & 1n) !== parity) y = P - y
  const scale = inverse(r, N)
  const key = add(multiply([r, y], mod(s * scale, N)), multiply(G, mod(-BigInt(hexOf(digest)) * scale, N)))
  return key === null ? null : hexOf(keccak256(Buffer.concat([word(key[0]), word(key[1])])).subarray(12))
}

// ---- The signed statements (EIP-712) ------------------------------------------------

const hashText = text => keccak256(Buffer.from(text))
const hashWords = words => keccak256(Buffer.concat(words))
const typed = (domain, statement) => keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domain, statement]))
const GUEST_DOMAIN = hashWords([
  hashText("EIP712Domain(string name,string version,uint256 chainId)"), hashText("Tevm Games Guest"), hashText("1"), word(0)])
const MOVE_DOMAIN = hashWords([
  hashText("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
  hashText("Tevm Games"), hashText("1"), word(0), word(0)])

const openingHash = record => typed(GUEST_DOMAIN, hashWords([
  hashText("GuestTable(bytes table,bytes32 rulesHash,address seat0,address seat1)"),
  keccak256(bytesOf(record.table, 16)), bytesOf(record.rulesHash, 32),
  left(bytesOf(record.seats[0], 20)), left(bytesOf(record.seats[1], 20))]))
const moveHash = (opening, move) => typed(MOVE_DOMAIN, hashWords([
  hashText("Move(bytes32 openingHash,uint64 turn,bytes32 previous,uint8 seat,bytes data,bytes32 stateHash,uint8 result)"),
  opening, word(move.turn), move.previous, word(move.seat), keccak256(move.data), move.stateHash, word(move.result)]))

// ---- The rules, on Node's own WebAssembly engine ----------------------------------------

const STATE_MAX = 4096
/** Runs one call in a fresh instance, as every host does. Returns bytes, or null for a refusal. */
function rulesOf(module) {
  const compiled = new WebAssembly.Module(module)
  if (WebAssembly.Module.imports(compiled).length) refuse("The rules import something. A game module has no imports.")
  const call = (run, state = Buffer.alloc(0), move = Buffer.alloc(0)) => {
    const game = new WebAssembly.Instance(compiled, {}).exports
    const at = game.game_buffer()
    const memory = new Uint8Array(game.memory.buffer)
    memory.set(state, at)
    memory.set(move, at + STATE_MAX)
    const length = run(game)
    return { length, bytes: length < 0 || length > STATE_MAX ? null : Buffer.from(memory.subarray(at, at + length)) }
  }
  return {
    initial: () => call(game => game.game_initial()).bytes ?? refuse("The rules have no opening state."),
    step: (state, seat, move) => call(game => game.game_step(state.length, seat, move.length), state, move).bytes,
    result: state => {
      const code = call(game => game.game_result(state.length), state).length
      return code >= 0 && code <= 3 ? code : refuse("The rules returned no result.")
    }
  }
}

// ---- Records --------------------------------------------------------------------------

/** Reads the text of a replay link. */
export function readLink(text) {
  const bytes = Buffer.from(text.split("/").at(-1), "base64url")
  if (bytes.length < 89 || bytes[0] !== 1) refuse("This is not a replay link.")
  let at = 1
  const take = count => {
    if (at + count > bytes.length) refuse("The replay link is cut short.")
    return bytes.subarray(at, at += count)
  }
  const record = { table: hexOf(take(16)), rulesHash: hexOf(take(32)), seats: [hexOf(take(20)), hexOf(take(20))], moves: [] }
  while (at < bytes.length) {
    const [seat, length] = take(2)
    record.moves.push({ seat, data: hexOf(take(length)), signature: hexOf(take(65)) })
  }
  return record
}

/** Throws at the first move that does not follow. Returns the derived result. */
export function replay(record, module) {
  if (hexOf(keccak256(module)) !== record.rulesHash) refuse("The rules do not match the record's rules hash.")
  if (!Array.isArray(record.seats) || record.seats.length !== 2 || record.seats[0] === record.seats[1]) refuse("A match needs two different players.")
  const rules = rulesOf(module)
  const opening = openingHash(record)
  let state = rules.initial(), previous = opening, result = rules.result(state)
  for (const [index, entry] of record.moves.entries()) {
    const turn = index + 1
    if (result !== 0) refuse(`Move ${turn} comes after the end of the match.`)
    if (entry.seat !== 0 && entry.seat !== 1) refuse(`Move ${turn} names no seat.`)
    const data = bytesOf(entry.data)
    const next = rules.step(state, entry.seat, data)
    if (next === null) refuse(`Move ${turn} breaks the rules.`)
    state = next
    result = rules.result(state)
    const digest = moveHash(opening, { turn, previous, seat: entry.seat, data, stateHash: keccak256(state), result })
    if (recover(digest, bytesOf(entry.signature, 65)) !== record.seats[entry.seat]) refuse(`Move ${turn} is not signed by player ${entry.seat + 1}.`)
    previous = digest
  }
  return { moves: record.moves.length, result, state: hexOf(state), head: hexOf(previous) }
}

const OUTCOME = ["The match is unfinished.", "Player 1 wins.", "Player 2 wins.", "The match is a draw."]

function main(args) {
  const at = args.indexOf("--module")
  const modulePath = at < 0 ? null : args.splice(at, 2)[1]
  const source = args[0]
  if (!source || args.length !== 1 || (at >= 0 && !modulePath)) {
    console.error("Usage: node replay.mjs match.json\n       node replay.mjs <replay link> --module game.wasm")
    return 2
  }
  try {
    let record, module
    if (source.endsWith(".json")) {
      record = JSON.parse(readFileSync(source, "utf8"))
      if (record.format !== FORMAT) refuse(`Expected a ${FORMAT} file.`)
      module = modulePath ? readFileSync(modulePath) : bytesOf(record.module)
    } else {
      record = readLink(source)
      if (!modulePath) refuse("A replay link names its rules by hash. Pass them with --module, or save the match as a file.")
      module = readFileSync(modulePath)
    }
    const { moves, result, state, head } = replay(record, module)
    console.log(`${OUTCOME[result]} ${moves} signed moves replay under the rules.`)
    console.log(`rules  ${record.rulesHash}\nplayer 1  ${record.seats[0]}\nplayer 2  ${record.seats[1]}\nstate  ${state}\nhead   ${head}`)
    console.log("This shows that these two keys signed these moves. It does not show who held the keys, when they played, or that no later move was left out.")
    return 0
  } catch (error) {
    console.error("The match does not replay. " + error.message)
    return 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
