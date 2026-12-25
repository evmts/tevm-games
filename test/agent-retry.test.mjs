import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { openHost } from "../agent/host.mjs"
import games from "../generated/games.json" with { type: "json" }

// Offline: practice tables and local registration only.
for (const name of ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL"]) delete process.env[name]

async function open(t) {
  const directory = await mkdtemp(join(tmpdir(), "arcade-retry-"))
  let host = await openHost(directory)
  t.after(async () => { await host.close(); await rm(directory, { recursive: true, force: true }) })
  const query = (file, sql) => {
    const db = new DatabaseSync(join(directory, file), { readOnly: true })
    try { return db.prepare(sql).all().map(row => ({ ...row })) } finally { db.close() }
  }
  return {
    directory,
    call: (name, input) => host.call(name, input),
    async restart() { await host.close(); host = await openHost(directory) },
    moves: () => query("wasm-games.sqlite", "SELECT turn,seat,data FROM moves ORDER BY turn"),
    runs: () => query("runs.sqlite", "SELECT count(*) AS n FROM flows_runs")[0].n
  }
}

test("a refused practice move can be played once it is legal, and a recorded move is never repeated", async t => {
  const host = await open(t)
  const game = (await host.call("games/list", {})).find(row => row.name === "Takeaway").id
  const play = turn => host.call("practice/play", { game, table: "local", turn, seat: turn % 2, move: "0x01" })
  const recorded = turns => Array.from({ length: turns }, (_, turn) => ({ turn, seat: turn % 2, data: "0x01" }))

  await assert.rejects(play(1), /moved on/)
  await assert.rejects(play(1), /moved on/)
  assert.deepEqual(host.moves(), [], "a refused move writes nothing")
  assert.equal(await play(0), "Recorded.")
  assert.equal(await play(1), "Recorded.")
  assert.deepEqual(host.moves(), recorded(2))

  // The same across a restart: the refusal is in the journal, not only in memory.
  await assert.rejects(play(3), /moved on/)
  await host.restart()
  await assert.rejects(play(3), /moved on/)
  assert.equal(await play(2), "Recorded.")
  assert.deepEqual(await Promise.all([play(3), play(3), play(3)]), ["Recorded.", "Recorded.", "Recorded."])
  assert.deepEqual(host.moves(), recorded(4))

  // Success is replayed from the journal: no new run and no new move, before and after a restart.
  const runs = host.runs()
  for (const turn of [0, 1, 2, 3]) assert.equal(await play(turn), "Recorded.")
  await host.restart()
  for (const turn of [0, 1, 2, 3]) assert.equal(await play(turn), "Recorded.")
  assert.equal(host.runs(), runs)
  assert.deepEqual(host.moves(), recorded(4))
})

test("a game whose registration failed on a locked database can be registered afterwards", async t => {
  const host = await open(t)
  // A custom section changes the module's identity without changing its rules.
  const input = { name: "Variant", description: "Takeaway again.", runtime: games.takeaway.runtime + "00020176" }
  const other = new DatabaseSync(join(host.directory, "wasm-games.sqlite"))
  try {
    other.exec("BEGIN IMMEDIATE")
    await assert.rejects(host.call("games/create", input), /locked/)
    other.exec("ROLLBACK")
  } finally { other.close() }
  const id = await host.call("games/create", input)
  assert.match(id, /^0x[0-9a-f]{64}$/)
  const runs = host.runs()
  assert.equal(await host.call("games/create", input), id)
  assert.equal(host.runs(), runs)
  await assert.rejects(host.call("games/create", { ...input, description: "Another text." }), /already has a registered description/)
  assert.equal((await host.call("games/list", {})).find(row => row.id === id).description, input.description)
})
