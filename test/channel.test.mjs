import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { Effect, Layer } from "effect"
import { AbiCodec } from "@tevm/effect"
import { nodeGameLayer } from "../agent/runtime.mjs"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Eip712, Eip712Live } from "voltaire-effect/crypto"
import { Address } from "voltaire-effect/primitives"
import { openChannel, propose, accept, moveMessage } from "../channel/Channel.vibe"

const { lines } = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url)))
const host = Layer.mergeAll(VoltaireAbiCodecLive, Eip712Live, nodeGameLayer)

test("two independent clients accept a signed transcript only for its Base opening", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const keys = [1, 2].map(i => Uint8Array.from({ length: 32 }, (_, j) => j === 31 ? i : 0))
    const seats = yield* Effect.forEach(keys, key => Effect.map(Address.fromPrivateKey(key), Address.toHex))
    const codec = yield* AbiCodec
    const opening = { chainId: 84532, lobby: "0x" + "12".repeat(20), seats,
      openingHash: "0x" + "ab".repeat(32), rulesHash: yield* codec.keccak256(lines.runtime) }
    let frame = yield* openChannel(opening, lines)
    const events = []
    for (const [turn, cell] of [0, 3, 1, 4, 2].entries()) {
      const seat = turn % 2
      const { move } = yield* propose(lines, frame, seat, "0x0" + cell)
      const statement = moveMessage(opening, move)
      const signature = yield* Eip712.signTypedData(statement, keys[seat])
      const forged = yield* Eip712.signTypedData(statement, keys[1 - seat])
      assert.equal((yield* Effect.flip(accept(opening, lines, frame, move, forged))).reason, "wrong signer")
      events.push({ move, signature })
      frame = yield* accept(opening, lines, frame, move, signature)
    }
    assert.equal(frame.result, 1)
    assert.match((yield* Effect.flip(accept(opening, lines, frame, events[0].move, events[0].signature))).reason, /head/)
    let recovered = yield* openChannel(opening, lines)
    const other = { ...opening, lobby: "0x" + "34".repeat(20) }
    assert.equal((yield* Effect.flip(accept(other, lines, recovered, events[0].move, events[0].signature))).reason, "wrong signer")
    for (const { move, signature } of events) recovered = yield* accept(opening, lines, recovered, move, signature)
    assert.deepEqual(recovered, frame)
  }).pipe(Effect.provide(host)))
})

test("opening rejects a rules hash that does not match the supplied bytecode", async () => {
  const opening = {
    chainId: 84532,
    lobby: "0x" + "12".repeat(20),
    seats: ["0x" + "34".repeat(20), "0x" + "56".repeat(20)],
    openingHash: "0x" + "ab".repeat(32),
    rulesHash: "0x" + "00".repeat(32)
  }
  const error = await Effect.runPromise(
    Effect.flip(openChannel(opening, lines)).pipe(Effect.provide(host))
  )
  assert.equal(error.reason, "rules bytecode mismatch")
})
