import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { startWorker } from "./worker.mjs"
import { byte, device, follow, legal } from "./support/guests.mjs"

// The production Worker bundle in workerd, with its SQLite Durable Objects on disk.
test("two browsers play a free match through the production Worker, across a restart", { timeout: 120_000 }, async t => {
  const storage = await mkdtemp(join(tmpdir(), "arcade-guest-worker-"))
  t.after(() => rm(storage, { recursive: true, force: true }))
  // No chain: a free table must never need one.
  const config = { rpc: "http://127.0.0.1:9", firstBlock: 0, lobby: "0x" + "11".repeat(20), rules: { lines: "0x" + "22".repeat(20), takeaway: "0x" + "33".repeat(20) } }
  let api = await startWorker(t, config, storage)
  const handle = async ({ method, path, body }) => {
    const response = await fetch(new URL("." + path, api), { method, ...(body === null ? {} : { body, headers: { "content-type": "application/json" } }) })
    return { status: response.status, body: await response.text() }
  }
  const unknown = "0x" + "ef".repeat(16)
  assert.equal((await handle({ method: "GET", path: "/tables/" + unknown, body: null })).status, 404)
  assert.equal((await handle({ method: "POST", path: "/tables/" + unknown + "/join", body: "{}" })).status, 404)

  const script = await fetch(new URL("../downloads/replay.mjs", api))
  assert.match(await script.text(), /imports nothing but Node/)

  const ana = device(handle), ben = device(handle)
  const { id } = await ana.port.open("volley", 0)
  await ben.port.join(id)
  const match = "guest:" + id
  const a = follow(ana.port, match), b = follow(ben.port, match)
  t.after(() => { a.stop(); b.stop() })
  const slow = []
  let last
  for (let count = 0; ; count++) {
    [last] = await Promise.all([a, b].map(side => side.when(stream => stream.opponentSeated && stream.events.length === count)))
    const { seat, moves, result } = await legal("volley", last.events)
    if (result !== 0) break
    if (count === 3) {
      // A second workerd process opens the same storage. Both players keep their pages open.
      const next = await startWorker(t, config, storage)
      api = next
      ana.wake(); ben.wake()
    }
    const started = performance.now()
    await [ana, ben][seat].port.submit({ matchId: match, seq: count, seat, moveData: byte(moves[moves.length >> 1]) })
    await [b, a][seat].when(stream => stream.events.length === count + 1)
    slow.push(performance.now() - started)
  }
  slow.sort((x, y) => x - y)
  t.diagnostic(`${last.events.length} moves, median ${slow[slow.length >> 1].toFixed(0)} ms from signing to the opponent's screen`)
  assert.ok(last.events.length >= 7)
})
