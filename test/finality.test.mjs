import assert from "node:assert/strict"
import test from "node:test"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Transport } from "@tevm/effect"
import { confirmReceipt, receiptPhase } from "../network/finality.vibe"

// A receipt is only a claim about one block. The client charges a seat, clears a pending charge
// and records a deployment on the strength of receiptPhase, so it must not call a receipt final
// before Base's safe head covers it, nor when Base replaced the block that held it.

const mined = "0x" + "aa".repeat(32), replaced = "0x" + "bb".repeat(32), txHash = "0x" + "cc".repeat(32)
const receipt = (status = "0x1") => ({ transactionHash: txHash, blockHash: mined, blockNumber: "0x64", status, logs: [] })

/** Base as one node reports it. `head` is its safe height and `blocks` its canonical hashes. */
const provide = (base, effect) => Effect.provide(effect, Layer.succeed(Transport, {
  request: (method, [tag]) => Effect.sync(() => {
    assert.equal(method, "eth_getBlockByNumber")
    const number = tag === "safe" ? base.head : BigInt(tag)
    if (number === null) return null
    const hash = number === 100n ? base.at100 : "0x" + number.toString(16).padStart(64, "0")
    return hash === null ? null : { number: "0x" + number.toString(16), hash, timestamp: "0x1" }
  })
}))
const phase = (base, { status, height } = {}) =>
  Effect.runPromise(provide({ head: 100n, at100: mined, ...base }, receiptPhase(receipt(status), height)))

test("a receipt is final only in a canonical block at or below Base's safe head", async () => {
  assert.equal(await phase({ head: 100n }), "confirmed")
  assert.equal(await phase({ head: 250n }), "confirmed")
  assert.equal(await phase({ head: 100n }, { status: "0x0" }), "reverted")
  // Above the safe head nothing is decided, not even a revert or a replaced block.
  assert.equal(await phase({ head: 99n }), "pending")
  assert.equal(await phase({ head: 99n }, { status: "0x0" }), "pending")
  assert.equal(await phase({ head: 99n, at100: replaced }), "pending")
  assert.equal(await phase({ head: null }), "pending")
  // The status of a receipt from a dropped block says nothing about the transaction.
  for (const status of ["0x1", "0x0"]) {
    assert.equal(await phase({ head: 101n, at100: replaced }, { status }), "orphaned")
    assert.equal(await phase({ head: 101n, at100: null }, { status }), "orphaned")
  }
})

test("a caller's own confirmed height decides, not a newer safe head", async () => {
  assert.equal(await phase({ head: 250n }, { height: 99n }), "pending")
  assert.equal(await phase({ head: 250n }, { height: 100n }), "confirmed")
  assert.equal(await phase({ head: 250n }, { height: 0n }), "pending")
})

/** Start confirmReceipt, apply `change` to Base while it waits, and report how it ended. */
const confirm = (base, change, wait, status) => Effect.runPromise(Effect.gen(function* () {
  const outcome = Effect.match(confirmReceipt(receipt(status)), { onSuccess: () => "confirmed", onFailure: error => error.code })
  const running = yield* Effect.forkChild(provide(base, outcome))
  yield* TestClock.adjust("1 minute")
  assert.equal(running.pollUnsafe(), undefined, "decided before the safe head reached the receipt")
  Object.assign(base, change)
  yield* TestClock.adjust(wait)
  return yield* Fiber.join(running)
}).pipe(Effect.provide(TestClock.layer())))

test("confirmation waits for the safe head and then reports what Base kept", { timeout: 20000 }, async () => {
  const waiting = () => ({ head: 99n, at100: mined })
  assert.equal(await confirm(waiting(), { head: 100n }, "1 minute"), "confirmed")
  assert.equal(await confirm(waiting(), { head: 100n }, "1 minute", "0x0"), "reverted")
  // Base replaced the block during the wait. The payment did not happen in it.
  assert.equal(await confirm(waiting(), { head: 100n, at100: replaced }, "1 minute"), "reorg")
  // A stalled safe head ends in an explicit failure, never in success or an endless wait.
  assert.equal(await confirm(waiting(), {}, "1 day"), "unconfirmed")
})
