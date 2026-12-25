// Traces one signed Takeaway move through channel/Channel.vibe, off chain.
// The keys (1 and 2), lobby and opening hash are the dummy fixture of test/channel.test.mjs.
// Needs the npm packages of the repository. Run from the repository root:
//   node --import=vibelang/register experiments/videos/tevm-games/examples/signed-move.mjs
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { Effect, Layer } from "effect"
import { AbiCodec } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Eip712, Eip712Live } from "voltaire-effect/crypto"
import { Address } from "voltaire-effect/primitives"
import { DatabaseSync } from "node:sqlite"
import { nodeGameLayer } from "../../../../agent/runtime.mjs"
import { openChannel, propose, accept, moveMessage } from "../../../../channel/Channel.vibe"
import { sqlEventStore } from "../../../../network/store.vibe"

const { takeaway } = JSON.parse(await readFile(new URL("../../../../generated/games.json", import.meta.url), "utf8"))
const host = Layer.mergeAll(VoltaireAbiCodecLive, Eip712Live, nodeGameLayer)
const trace = await Effect.runPromise(Effect.gen(function* () {
  const keys = [1, 2].map(i => Uint8Array.from({ length: 32 }, (_, j) => j === 31 ? i : 0))
  const seats = yield* Effect.forEach(keys, key => Effect.map(Address.fromPrivateKey(key), Address.toHex))
  const codec = yield* AbiCodec
  const opening = { chainId: 84532, lobby: "0x" + "12".repeat(20), seats,
    openingHash: "0x" + "ab".repeat(32), rulesHash: yield* codec.keccak256(takeaway.runtime) }
  const before = yield* openChannel(opening, takeaway)
  const { move, state } = yield* propose(takeaway, before, 0, "0x03")
  const statement = moveMessage(opening, move)
  const signature = yield* Eip712.signTypedData(statement, keys[0])
  const refused = []
  const refuse = function* (label, changed, sig) {
    const failure = yield* Effect.flip(accept(opening, takeaway, before, changed, sig))
    refused.push({ label, reason: failure.reason })
  }
  yield* refuse("stale head", { ...move, previous: "0x" + "00".repeat(32) }, signature)
  yield* refuse("other seat's key", move, yield* Eip712.signTypedData(statement, keys[1]))
  // Correctly signed, but it claims a state the rules do not produce.
  const lie = { ...move, stateHash: yield* codec.keccak256("0x0001") }
  yield* refuse("false state hash", lie, yield* Eip712.signTypedData(moveMessage(opening, lie), keys[0]))
  const after = yield* accept(opening, takeaway, before, move, signature)
  assert.equal(after.state, state)
  // The relay's own event store, on an in-memory SQLite database. The HTTP relay itself is not run.
  const db = new DatabaseSync(":memory:")
  const store = yield* sqlEventStore((query, params) => db.prepare(query).all(...params))
  yield* store.create("trace", { frame: before })
  const event = { ...move, head: after.head, state: after.state }
  const stored = [yield* store.append("trace", event), yield* store.append("trace", event),
    yield* store.append("trace", { ...event, data: "0x02", head: "0x" + "cd".repeat(32) })]
  assert.deepEqual(stored, ["appended", "duplicate", "conflict"])
  return { rulesHash: opening.rulesHash, before, move, after, refused, stored }
}).pipe(Effect.provide(host)))
assert.deepEqual(trace.refused.map(r => r.reason), ["move does not extend the current head", "wrong signer",
  "claimed transition differs from Zig WASM replay"])
console.log(JSON.stringify(trace, null, 2))
