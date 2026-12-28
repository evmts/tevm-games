import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { networkOf, OPENINGS } from "../worker/openings.ts"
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

test("one network cannot open tables without end, and its open tables keep working", { timeout: 120_000 }, async t => {
  const api = await startWorker(t, null)
  const from = address => async ({ method, path, body }) => {
    const response = await fetch(new URL("." + path, api), {
      method, headers: { "cf-connecting-ip": address, ...(body === null ? {} : { "content-type": "application/json" }) }, ...(body === null ? {} : { body })
    })
    return { status: response.status, body: await response.text(), retry: response.headers.get("retry-after") }
  }
  const ana = device(from("2001:db8:7:1::1"))
  const { id } = await ana.port.open("volley", 0)
  // Every request comes from another address of the same /64.
  for (let n = 2; n <= OPENINGS.limit; n++) await device(from("2001:db8:7:1::" + n.toString(16))).port.open("volley", 0)
  const refused = device(from("2001:db8:7:1:ffff:1:2:3"))
  await assert.rejects(refused.port.open("volley", 0), /Too many tables were opened from your network/)
  assert.deepEqual(refused.port.list(), [], "a refused table leaves no seat on the device")
  const answer = await from("2001:db8:7:1::1")({ method: "PUT", path: "/tables/0x" + "ab".repeat(16), body: "{}" })
  assert.deepEqual([answer.status, answer.retry], [429, "60"])

  // The full network can still sit down, and its neighbours can still open.
  const ben = device(from("2001:db8:7:1::9"))
  assert.equal((await ben.port.join(id)).seat, 1)
  await device(from("2001:db8:7:2::1")).port.open("volley", 0)
  await device(from("203.0.113.9")).port.open("volley", 0)
})

test("addresses of one IPv6 network share a key", () => {
  for (const address of ["2001:db8:0:1::", "2001:0DB8:0000:0001:0:0:0:5", "2001:db8:0:1:ffff:ffff:ffff:ffff", "2001:db8::1:0:0:0:9"]) {
    assert.equal(networkOf(address), "2001:db8:0:1::/64", address)
  }
  assert.equal(networkOf("::1"), "0:0:0:0::/64")
  assert.notEqual(networkOf("2001:db8:0:2::1"), networkOf("2001:db8:0:1::1"))
  assert.equal(networkOf("203.0.113.9"), "203.0.113.9")
})
