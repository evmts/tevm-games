// node --test prover/test/witness.test.mjs
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  HEADER_LEN, decodePublicValues, decodeWitness, encodeWitness, hexOf
} from "../witness.mjs"

const fill = (byte, size) => hexOf(new Uint8Array(size).fill(byte))

// The same values as `sample` in guest/src/lib.rs.
const opening = {
  chainId: 8453,
  lobby: fill(0x11, 20),
  gameId: 7n,
  rules: fill(0x22, 20),
  settingsHash: fill(0x33, 32),
  mode: 1,
  verifier: fill(0x44, 20),
  feePerSeat: "1000000",
  hub: fill(0x55, 20),
  seats: [fill(0x66, 20), fill(0x77, 20)],
  openedAt: 1_700_000_000,
  settleDeadline: 1_700_003_600
}
const module = new Uint8Array([0x00, 0x61, 0x73, 0x6d])
const events = [
  { turn: 1, previous: fill(1, 32), seat: 0, data: "0x010203", stateHash: fill(2, 32), result: 0, signature: fill(0xaa, 64) + "1b" },
  { turn: 2, previous: fill(3, 32), seat: 1, data: "0x", stateHash: fill(4, 32), result: 1, signature: fill(0xbb, 64) + "1c" }
]

test("layout matches guest/src/lib.rs", () => {
  const bytes = encodeWitness({ opening, module, events })
  assert.equal(bytes.length, HEADER_LEN + 4 + 4 + 4 + (1 + 2 + 3 + 65) + (1 + 2 + 65))
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), "TGW1")
  assert.equal(hexOf(bytes.subarray(4, 12)), "0x0000000000002105")
  assert.equal(hexOf(bytes.subarray(12, 32)), opening.lobby)
  assert.equal(bytes[63], 7)
  assert.equal(hexOf(bytes.subarray(64, 84)), opening.rules)
  assert.equal(hexOf(bytes.subarray(84, 116)), opening.settingsHash)
  assert.equal(bytes[116], 1)
  assert.equal(hexOf(bytes.subarray(117, 137)), opening.verifier)
  assert.equal(hexOf(bytes.subarray(166, 169)), "0x0f4240")
  assert.equal(hexOf(bytes.subarray(169, 189)), opening.hub)
  assert.equal(hexOf(bytes.subarray(189, 209)), opening.seats[0])
  assert.equal(hexOf(bytes.subarray(209, 229)), opening.seats[1])
  assert.equal(hexOf(bytes.subarray(229, 237)), "0x000000006553f100")
  assert.equal(hexOf(bytes.subarray(237, 245)), "0x000000006553ff10")
  assert.equal(hexOf(bytes.subarray(245, 253)), "0x000000040061736d")
  assert.equal(hexOf(bytes.subarray(253, 257)), "0x00000002")
  assert.equal(hexOf(bytes.subarray(257, 263)), "0x000003010203")
  assert.equal(bytes[263 + 64], 0x1b)
  assert.equal(hexOf(bytes.subarray(328, 331)), "0x010000")
})

test("encoding is deterministic and round-trips", () => {
  const first = encodeWitness({ opening, module, events })
  const back = decodeWitness(first)
  assert.equal(back.opening.chainId, 8453n)
  assert.equal(back.opening.feePerSeat, 1_000_000n)
  assert.deepEqual(back.opening.seats, opening.seats)
  assert.deepEqual([...back.module], [...module])
  assert.deepEqual(back.events.map(e => e.data), ["0x010203", "0x"])
  assert.deepEqual(encodeWitness(back), first)
})

test("invalid input is rejected with the field name", () => {
  const withEvent = patch => encodeWitness({ opening, module, events: [{ ...events[0], ...patch }] })
  assert.throws(() => withEvent({ seat: 2 }), /events\[0\]\.seat/)
  assert.throws(() => withEvent({ turn: 2 }), /events\[0\]\.turn/)
  assert.throws(() => withEvent({ signature: "0x00" }), /events\[0\]\.signature/)
  assert.throws(() => withEvent({ signature: fill(0xaa, 64) + "1d" }), /invalid v/)
  assert.throws(() => withEvent({ data: hexOf(new Uint8Array(1025)) }), /events\[0\]\.data/)
  assert.throws(() => encodeWitness({ opening, module, events: [] }), /events/)
  assert.throws(() => encodeWitness({ opening, module: new Uint8Array(65537), events }), /module/)
  assert.throws(() => encodeWitness({ opening: { ...opening, mode: 2 }, module, events }), /opening\.mode/)
  assert.throws(() => encodeWitness({ opening: { ...opening, lobby: "0x11" }, module, events }), /opening\.lobby/)
  assert.throws(() => encodeWitness({ opening: { ...opening, chainId: -1 }, module, events }), /opening\.chainId/)

  const bytes = encodeWitness({ opening, module, events })
  assert.throws(() => decodeWitness(bytes.subarray(0, bytes.length - 1)), /truncated/)
  const trailing = new Uint8Array(bytes.length + 1)
  trailing.set(bytes)
  assert.throws(() => decodeWitness(trailing), /trailing/)
})

test("public values decode into the lobby claim", () => {
  const bytes = new Uint8Array(160)
  bytes.fill(1, 0, 32)
  bytes.fill(2, 32, 64)
  bytes[95] = 9
  bytes.fill(3, 96, 128)
  bytes[159] = 2
  assert.deepEqual(decodePublicValues(bytes), {
    openingHash: fill(1, 32),
    eventStreamCommitment: fill(2, 32),
    eventCount: 9n,
    finalStateHash: fill(3, 32),
    result: 2
  })
  bytes[64] = 1
  assert.throws(() => decodePublicValues(bytes), /non-canonical/)
  assert.throws(() => decodePublicValues(new Uint8Array(159)), /160 bytes/)
})
