import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { openHost } from "../agent/host.mjs"

test("a refused practice move is played again once it is legal, and a recorded one is not", async t => {
  const directory = await mkdtemp(join(tmpdir(), "arcade-retry-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  // No public network, relay or inherited port: the host is local and offline.
  for (const name of ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL"]) delete process.env[name]
  // Every session opens the directory again, as a new MCP process does.
  const session = async use => {
    const host = await openHost(directory)
    try { return await use((name, input) => host.call(name, input)) } finally { await host.close() }
  }
  const runs = () => {
    const db = new DatabaseSync(join(directory, "runs.sqlite"), { readOnly: true })
    try {
      const rows = db.prepare("SELECT status,count(*) AS n FROM flows_runs GROUP BY status").all()
      return Object.fromEntries(rows.map(row => [row.status, row.n]))
    } finally { db.close() }
  }
  const { first, second } = await session(async call => {
    const { id: game } = (await call("games/list", {})).find(row => row.name === "Takeaway")
    const first = { game, table: "local", turn: 0, seat: 0, move: "0x01" }
    const second = { game, table: "local", turn: 1, seat: 1, move: "0x02" }
    // The second move arrives before the first one: refused, in this session and in the next.
    await assert.rejects(call("practice/play", second), /moved on/)
    return { first, second }
  })
  await session(async call => {
    await assert.rejects(call("practice/play", second), /moved on/)
    assert.equal(await call("practice/play", first), "Recorded.")
    // The same call is legal now. Two callers may send it at once: they share one run.
    assert.deepEqual(await Promise.all([call("practice/play", second), call("practice/play", second)]), ["Recorded.", "Recorded."])
    assert.deepEqual(runs(), { completed: 2, failed: 2 })
  })
  // A recorded call answers from the journal, whether or not an earlier attempt failed.
  await session(async call => {
    assert.equal(await call("practice/play", first), "Recorded.")
    assert.equal(await call("practice/play", second), "Recorded.")
    assert.equal((await call("practice/observe", { game: first.game, table: "local" })).turn, 2)
  })
  assert.deepEqual(runs(), { completed: 2, failed: 2 })
})
