// The real store over real free tables: only the browser is replaced.
import assert from "node:assert/strict"
import test from "node:test"
import { openGuestTables } from "../agent/guest.mjs"
import { ArcadeStore } from "../src/state/store.ts"
import { device, engine } from "./support/guests.mjs"

const SYNC = { lobbyId: "", action: "", game: "volley", route: "games", move: 0, theme: "system" }

async function arcade(handle, storage = new Map(), platform = {}) {
  const player = device(handle)
  const seen = []
  const store = new ArcadeStore({
    agent: { games: async () => [], endpoint: async () => null },
    lobbies: { list: async () => [] },
    engine: {
      initial: engine.initial, result: engine.result,
      step: async (...call) => { try { return { ok: true, ...await engine.step(...call) } } catch { return { ok: false, reason: "illegal" } } }
    },
    matches: { watch: () => () => {}, submit: async () => { throw new Error("no live tables here") } },
    guests: player.port
  }, {
    readStorage: key => storage.get(key) ?? null,
    writeStorage: (key, value) => { value === null ? storage.delete(key) : storage.set(key, value) },
    applyTheme() {}, showTable: id => seen.push(id), origin: "https://arcade.test/", ...platform
  })
  const until = async check => {
    for (const end = Date.now() + 20_000; Date.now() < end;) {
      const view = store.snapshot()
      if (check(view)) return view
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail("not reached: " + check + " in " + JSON.stringify({ notice: store.snapshot().notice, table: store.snapshot().table }))
  }
  return { store, storage, player, until, seen, send: intent => store.dispatch({ ...SYNC, ...intent }) }
}

test("practice survives an invitation, a record and a reload", async t => {
  const tables = await openGuestTables(null)
  t.after(() => tables.close())
  const ana = await arcade(tables.handle), ben = await arcade(tables.handle)
  await ana.store.start()
  await ben.store.start()
  ana.send({ kind: "open-guest", game: "volley", move: 0 })
  const invited = await ana.until(view => view.table?.phase === "waiting")
  const id = invited.table.guest.link.split("/").at(-1)

  ben.send({ kind: "start-practice", game: "takeaway" })
  await ben.until(view => view.table?.phase === "playing")
  ben.send({ kind: "play-move", move: 3 })
  await ben.until(view => view.table?.moves.length === 1)
  const saved = ben.storage.get("arcade.practice.v1")
  assert.ok(saved)
  ben.send({ kind: "visit-guest", lobbyId: id })
  await ben.until(view => view.table?.guest?.role === "visitor")
  assert.equal(ben.storage.get("arcade.practice.v1"), saved)
  ben.send({ kind: "join-guest" })
  await ben.until(view => view.table?.guest?.role === "player" && view.table.phase === "playing")
  ben.send({ kind: "leave-table" })
  await ben.until(view => view.table === null)
  assert.equal(ben.storage.get("arcade.practice.v1"), saved)
  ana.send({ kind: "leave-table" })

  const again = await arcade(tables.handle, ben.storage)
  await again.store.start()
  assert.equal((await again.until(view => view.table?.phase === "playing")).table.game, "takeaway")
  // Leaving practice itself still clears it.
  again.send({ kind: "leave-table" })
  assert.equal(ben.storage.has("arcade.practice.v1"), false)
})

test("a watcher has no moves to press and a damaged record says so", async t => {
  const tables = await openGuestTables(null)
  t.after(() => tables.close())
  const people = await Promise.all([1, 2, 3].map(() => arcade(tables.handle)))
  const [ana, ben, eve] = people
  t.after(() => { for (const one of people) one.send({ kind: "leave-table" }) })
  ana.send({ kind: "open-guest", game: "volley", move: 0 })
  const id = (await ana.until(view => view.table?.phase === "waiting")).table.guest.link.split("/").at(-1)
  ben.send({ kind: "visit-guest", lobbyId: id })
  await ben.until(view => view.table?.guest?.role === "visitor")
  ben.send({ kind: "join-guest" })
  await ana.until(view => view.table?.options.length === 25)
  await ben.until(view => view.table?.guest?.role === "player" && view.table.phase === "playing")
  eve.send({ kind: "visit-guest", lobbyId: id })
  const watching = await eve.until(view => view.table?.phase === "playing")
  assert.equal(watching.table.guest.role, "watcher")
  // The view names the seat each person holds. The move log and the heading depend on it.
  assert.deepEqual([ana, ben, eve].map(one => one.store.snapshot().table.seat), [0, 1, null])
  assert.deepEqual(watching.table.options, [])
  eve.send({ kind: "play-move", move: 0 })
  ana.send({ kind: "play-move", move: 2 })
  const reply = await ben.until(view => view.table?.moves.length === 1)
  assert.deepEqual(reply.table.options, [10, 11, 12, 13, 14])
  assert.equal((await eve.until(view => view.table?.moves.length === 1)).table.moves[0].seat, 0)

  const record = (await ana.until(view => view.table?.moves[0]?.status === "confirmed")).table.guest.record
  const code = record.split("/").at(-1)
  eve.send({ kind: "open-record", lobbyId: code })
  assert.equal((await eve.until(view => view.table?.guest?.role === "record")).table.shown, 0)
  eve.send({ kind: "open-record", lobbyId: code.slice(0, -3) + "AAA" })
  assert.match((await eve.until(view => view.notice !== null)).notice, /does not replay/)
})

test("the player who waits can send a reminder, by the share sheet or the clipboard", async t => {
  const tables = await openGuestTables(null)
  t.after(() => tables.close())
  const sent = [], copied = []
  const ana = await arcade(tables.handle, new Map(), { share: async (link, text) => { sent.push([link, text]); throw new Error("closed") } })
  const ben = await arcade(tables.handle, new Map(), { copyText: async text => { copied.push(text) } })
  t.after(() => { for (const one of [ana, ben]) one.send({ kind: "leave-table" }) })
  const remind = view => view.table?.guest?.remind
  ana.send({ kind: "open-guest", game: "volley", move: 0 })
  const link = (await ana.until(view => view.table?.phase === "waiting")).table.guest.link
  assert.equal(remind(ana.store.snapshot()), "none", "nobody is there to remind")
  ben.send({ kind: "visit-guest", lobbyId: link.split("/").at(-1) })
  await ben.until(view => view.table?.guest?.role === "visitor")
  ben.send({ kind: "join-guest" })
  await ben.until(view => remind(view) === "offer")
  await ana.until(view => view.table?.options.length === 25)
  assert.equal(remind(ana.store.snapshot()), "none", "it is her own move")
  ana.send({ kind: "remind-opponent" })
  assert.deepEqual(sent, [])

  ben.send({ kind: "remind-opponent" })
  await ben.until(view => remind(view) === "copied")
  assert.deepEqual(copied, ["Your move in Volley. " + link])
  ana.send({ kind: "play-move", move: 2 })
  await ana.until(view => remind(view) === "offer")
  // Looking back at an earlier position does not change whose move it is.
  ana.send({ kind: "show-move", move: 0 })
  assert.equal(remind(await ana.until(view => view.table.shown === 0)), "offer")
  ana.send({ kind: "remind-opponent" })
  assert.deepEqual(sent, [[link, "Your move in Volley."]])
  // The next wait is a new one.
  await ben.until(view => view.table?.options.length > 0)
  ben.send({ kind: "play-move", move: ben.store.snapshot().table.options[0] })
  await ben.until(view => remind(view) === "offer")
})
