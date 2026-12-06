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
import { replayArchive, replayArchiveFrame } from "../channel/Journal.vibe"

const { lines, takeaway } = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url)))
const host = Layer.mergeAll(VoltaireAbiCodecLive, Eip712Live, nodeGameLayer)
const hex = bytes => Buffer.from(bytes).toString("hex")
const refused = effect => Effect.map(Effect.flip(effect), failure => failure.reason)

// The saved-log replay of channel/Journal.vibe, checked against the properties proved for
// its model in verify/lean/TevmGamesVerify/Channel.lean.
test("a saved match replays only as the exact signed log of its own Base opening", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const keys = [1, 2].map(i => Uint8Array.from({ length: 32 }, (_, j) => j === 31 ? i : 0))
    const seats = yield* Effect.forEach(keys, key => Effect.map(Address.fromPrivateKey(key), Address.toHex))
    const codec = yield* AbiCodec
    const lobby = "0x" + "12".repeat(20)
    const opening = { gameId: 7, chainId: 8453, lobby, seats,
      openingHash: "0x" + "ab".repeat(32), rulesHash: yield* codec.keccak256(lines.runtime) }
    const id = `8453:${lobby}:7`

    // Sign a five-move win for seat 0 and keep every intermediate frame.
    let frame = yield* openChannel(opening, lines)
    const frames = [frame]
    const events = []
    for (const [turn, cell] of [0, 3, 1, 4, 2].entries()) {
      const seat = turn % 2
      const moveData = "0x0" + cell
      const { move } = yield* propose(lines, frame, seat, moveData)
      const signed = yield* Eip712.signTypedData(moveMessage(opening, move), keys[seat])
      frame = yield* accept(opening, lines, frame, move, signed)
      frames.push(frame)
      events.push({ seq: turn, seat, moveData, signer: seats[seat],
        signature: "0x" + hex(signed.r) + hex(signed.s) + signed.v.toString(16).padStart(2, "0") })
    }
    assert.equal(frame.result, 1)

    // Batch replay equals the incremental accepts, at every prefix (replay_cons, replay_turn).
    for (let length = 0; length <= events.length; length++) {
      const replayed = yield* replayArchiveFrame(id, { matchId: id, opening, events: events.slice(0, length) }, lines)
      assert.deepEqual(replayed, frames[length])
      assert.equal(replayed.turn, length)
      // Every frame before the last is still running (replay_prefix_running).
      assert.equal(replayed.result, length === events.length ? 1 : 0)
    }
    const stream = yield* replayArchive(id, { matchId: id, opening, events }, lines)
    assert.deepEqual(stream, { matchId: id, opponentSeated: true, events, opening })

    const archive = changed => ({ matchId: id, opening, events, ...changed })
    const replay = (changed, as = id, rules = lines) => refused(replayArchiveFrame(as, archive(changed), rules))
    const edit = (index, change) => events.map((event, at) => at === index ? { ...event, ...change } : event)

    // No event can follow a terminal frame (replay_after_terminal).
    const extra = { ...events[1], seq: 5, seat: 1, moveData: "0x05" }
    assert.equal(yield* replay({ events: [...events, extra] }), "invalid seat or closed channel")
    // The log is ordered: a gap or a swap is refused.
    assert.equal(yield* replay({ events: events.slice(1) }), "invalid saved move")
    assert.equal(yield* replay({ events: [events[0], events[2], events[1], events[3], events[4]] }), "invalid saved move")
    // Replaying seat 0's signed move at turn 1 is seat 0 moving out of turn.
    assert.equal(yield* replay({ events: [events[0], { ...events[0], seq: 1 }] }), "revert")
    // A changed move no longer matches its signature. An illegal move is refused by the rules.
    assert.equal(yield* replay({ events: edit(2, { moveData: "0x08" }) }), "wrong signer")
    assert.equal(yield* refused(replayArchiveFrame(id, archive({ events: edit(1, { moveData: "0x00" }) }), lines)), "revert")
    // The signer must be the seat's address, and the signature must be 65 bytes of hex.
    assert.equal(yield* replay({ events: edit(0, { signer: seats[1] }) }), "invalid saved move")
    assert.equal(yield* replay({ events: edit(0, { seat: 2 }) }), "invalid saved move")
    assert.equal(yield* replay({ events: edit(0, { signature: events[0].signature.slice(0, -2) }) }), "invalid saved move")
    assert.equal(yield* replay({ events: edit(0, { signature: events[1].signature }) }), "wrong signer")
    // The archive is bound to its match id, chain, lobby and game id.
    assert.equal(yield* replay({}, `8453:${lobby}:8`), "invalid saved channel")
    assert.equal(yield* replay({ matchId: `8453:${lobby}:8` }), "invalid saved channel")
    assert.equal(yield* replay({ opening: { ...opening, chainId: 84532 } }), "invalid saved channel")
    assert.equal(yield* replay({ opening: { ...opening, gameId: 8 } }), "invalid saved channel")
    assert.equal(yield* replay({ opening: { ...opening, lobby: "0x" + "34".repeat(20) } }), "invalid saved channel")
    assert.equal(yield* replay({ events: "not a list" }), "invalid saved channel")
    assert.equal(yield* replay({ events: Array.from({ length: 16385 }, () => events[0]) }), "invalid saved channel")
    // Another opening hash or other rules replay to nothing.
    assert.equal(yield* replay({ opening: { ...opening, openingHash: "0x" + "cd".repeat(32) } }), "wrong signer")
    assert.equal(yield* replay({}, id, takeaway), "rules bytecode mismatch")
  }).pipe(Effect.provide(host)))
})
