import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import test from "node:test"
import { Effect, Layer } from "effect"
import { Transport } from "@tevm/effect"
import { readLobbyEvents } from "../src/BaseLobby.vibe"

const lobby = "0x" + "12".repeat(20)
const FIRST = 1000n
const SAFE = 21_500n
const quantity = value => "0x" + value.toString(16)
const hash = digit => "0x" + digit.repeat(64)

/** A Base RPC whose earlier log pages answer later than the pages after them. */
function rpc({ logs = () => [], recheck = hash("a") } = {}) {
  const ranges = []
  let active = 0
  let peak = 0
  const answer = async (method, [params]) => {
    if (method === "eth_chainId") return "0x2105"
    if (method === "eth_getBlockByNumber") {
      return { number: quantity(SAFE), hash: params === "safe" ? hash("a") : recheck }
    }
    assert.equal(method, "eth_getLogs")
    assert.equal(params.address, lobby)
    const range = [BigInt(params.fromBlock), BigInt(params.toBlock)]
    const index = ranges.push(range) - 1
    peak = Math.max(peak, ++active)
    await sleep(5 * (4 - index % 4))
    active--
    return logs(...range)
  }
  const layer = Layer.succeed(Transport, {
    request: (method, params = []) => Effect.tryPromise({ try: () => answer(method, params), catch: cause => cause })
  })
  const scan = () => Effect.runPromise(Effect.provide(
    readLobbyEvents({ chainId: 8453n, lobby, firstBlock: FIRST }), layer))
  return { scan, ranges, peak: () => peak }
}

// Two logs per page, one on each boundary block.
const boundary = (from, to) => [from, to].map(block => ({ blockNumber: quantity(block), removed: false }))

test("the lobby scan reads every block once, four pages at a time, and keeps log order", async () => {
  const base = rpc({ logs: boundary })
  const view = await base.scan()
  const expected = []
  for (let from = FIRST; from <= SAFE; from += 2000n) {
    expected.push([from, from + 1999n < SAFE ? from + 1999n : SAFE])
  }
  assert.deepEqual(base.ranges.toSorted((a, b) => Number(a[0] - b[0])), expected)
  assert.deepEqual(view.events.map(event => BigInt(event.blockNumber)), expected.flat())
  assert.equal(view.block, SAFE)
  assert.equal(view.hash, hash("a"))
  assert.equal(base.peak(), 4)
})

test("the lobby scan refuses a removed log, a failed page or a changed anchor", async () => {
  const unconfirmed = { _tag: "UnconfirmedLobbyHistory" }
  const removed = rpc({ logs: from => [{ blockNumber: quantity(from), removed: from === 5000n }] })
  await assert.rejects(removed.scan(), unconfirmed)
  const failed = rpc({ logs: from => { if (from === 5000n) throw new Error("rate limited"); return [] } })
  await assert.rejects(failed.scan(), /rate limited/)
  assert.ok(failed.ranges.length < 11, "a failed page stops the scan")
  await assert.rejects(rpc({ recheck: hash("b") }).scan(), unconfirmed)
})
