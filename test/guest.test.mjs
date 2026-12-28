import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Effect } from "effect"
import { openGuestTables } from "../agent/guest.mjs"
import { readLink, recover, keccak256, replay } from "../agent/replay.mjs"
import { decodeRecord, encodeRecord, parseRecordFile, recordFile } from "../src/record.ts"
import { byte, device, engine, follow, games, legal, moduleBytes } from "./support/guests.mjs"

const host = async t => {
  const tables = await openGuestTables(null)
  t.after(() => tables.close())
  return tables
}
const recordOf = (id, stream) => ({
  table: id, rulesHash: stream.opening.rulesHash, seats: stream.opening.seats,
  moves: stream.events.map(event => ({ seat: event.seat, data: event.moveData, signature: event.signature }))
})
async function seated(t, game = "volley", tables) {
  tables ??= await host(t)
  const ana = device(tables.handle), ben = device(tables.handle)
  const opened = await ana.port.open(game, 0)
  const joined = await ben.port.join(opened.id)
  const id = "guest:" + opened.id
  const a = follow(ana.port, id), b = follow(ben.port, id)
  t.after(() => { a.stop(); b.stop(); ana.end(); ben.end() })
  return { tables, ana, ben, opened, joined, id, a, b }
}
/** Both devices play `pick` of the legal moves until the match ends or `limit` moves are made. */
async function playOut({ ana, ben, id, a, b }, game, limit = 99, pick = moves => moves[Math.floor(moves.length * 0.6)]) {
  for (let count = a.latest()?.events.length ?? 0; count < limit; count++) {
    const [now] = await Promise.all([a, b].map(side => side.when(stream => stream.opponentSeated && stream.events.length === count)))
    const { seat, moves, result } = await legal(game, now.events)
    if (result !== 0) return now
    await [ana, ben][seat].port.submit({ matchId: id, seq: count, seat, moveData: byte(pick(moves)) })
  }
  return a.when(stream => stream.events.length === limit)
}

for (const game of ["volley", "lines", "takeaway"]) {
  test(`an invited guest finishes a free ${game} match, and a stranger replays it without the arcade`, async t => {
    const table = await seated(t, game)
    assert.deepEqual([table.opened.seat, table.joined.seat], [0, 1])
    const last = await playOut(table, game)
    assert.deepEqual(table.b.latest().events, last.events)
    const { result } = await legal(game, last.events)
    assert.ok(result > 0)

    const record = recordOf(table.opened.id, last)
    // The link, the file and the independent reader agree on every field.
    const link = encodeRecord(record)
    assert.deepEqual(decodeRecord(link), record)
    assert.deepEqual(readLink("https://games.tevm.sh/#/games/r/" + link), record)
    assert.deepEqual(parseRecordFile(recordFile(record, games[game].rules.runtime)), record)
    const checked = replay(record, moduleBytes(game))
    assert.equal(checked.result, result)
    assert.equal(checked.moves, last.events.length)
    assert.deepEqual((await table.ana.port.replay(record)).stream.events, last.events)

    const directory = await mkdtemp(join(tmpdir(), "arcade-record-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, "match.json")
    await writeFile(path, recordFile(record, games[game].rules.runtime))
    const command = new URL("../agent/replay.mjs", import.meta.url).pathname
    assert.match(execFileSync(process.execPath, [command, path], { encoding: "utf8" }), /signed moves replay under the rules/)
  })
}

test("changing any part of a record fails both replays", async t => {
  const table = await seated(t)
  const record = recordOf(table.opened.id, await playOut(table, "volley", 6))
  assert.equal(replay(record, moduleBytes("volley")).result, 0)
  const flip = (hex, at) => hex.slice(0, at) + (Number.parseInt(hex[at], 16) ^ 1).toString(16) + hex.slice(at + 1)
  const move = (at, change) => ({ ...record, moves: record.moves.map((entry, index) => index === at ? { ...entry, ...change } : entry) })
  const changed = [
    { ...record, table: flip(record.table, 9) },
    { ...record, rulesHash: games.lines.hash },
    { ...record, seats: [record.seats[1], record.seats[0]] },
    { ...record, seats: [flip(record.seats[0], 20), record.seats[1]] },
    { ...record, seats: [record.seats[0], record.seats[0]] },
    { ...record, moves: record.moves.slice(1) },
    { ...record, moves: [record.moves[1], record.moves[0], ...record.moves.slice(2)] },
    { ...record, moves: [...record.moves, record.moves.at(-1)] },
    move(2, { seat: 1 }), move(2, { data: "0x19" }), move(2, { data: "0x" }), move(3, { data: record.moves[1].data }),
    // Every byte of one signature, on a one-move record so the sweep stays fast.
    ...Array.from({ length: 65 }, (_, at) => ({ ...record, moves: [{ ...record.moves[0], signature: flip(record.moves[0].signature, 3 + at * 2) }] }))
  ]
  for (const [index, bad] of changed.entries()) {
    assert.throws(() => replay(bad, moduleBytes(index === 1 ? "lines" : "volley")), undefined, "standalone accepted change " + index)
    await assert.rejects(table.ana.port.replay(bad), undefined, "arcade accepted change " + index)
  }
  // Leaving out the newest moves is the one change nobody can detect. It must still be a valid shorter match.
  assert.equal(replay({ ...record, moves: record.moves.slice(0, 4) }, moduleBytes("volley")).moves, 4)
})

test("damaged links and files are refused before any replay", async t => {
  const table = await seated(t)
  const link = encodeRecord(recordOf(table.opened.id, await playOut(table, "volley", 3)))
  for (const text of ["", "!", "AQ", "A".repeat(24_001), link.slice(0, -5), link + "AAAA", "Ag" + link.slice(2)]) {
    assert.throws(() => decodeRecord(text), /damaged/, text.slice(0, 20))
  }
  for (const text of ["", "[]", "null", "{}", JSON.stringify({ format: "tevm-games.match.v1", table: "0x" })]) {
    assert.throws(() => parseRecordFile(text), /damaged/, text)
  }
})

test("a lost answer never plays a move twice or loses it", async t => {
  const table = await seated(t)
  const { ana, a, b, id } = table
  await a.when(stream => stream.opponentSeated)
  // The host stores the move, but the first two answers never arrive, and neither does any reading that would show it.
  ana.fault = method => method === "GET" ? "after" : ana.requests.filter(line => line.startsWith("POST")).length <= 2 ? "after" : null
  await ana.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(7) })
  ana.fault = () => null
  ana.wake()
  assert.equal((await b.when(stream => stream.events.length > 0)).events.length, 1)
  assert.equal(ana.requests.filter(line => line === "POST /tables/ID/events").length, 3)
  await a.when(stream => stream.events.length === 1)
  await playOut(table, "volley")
})

test("a move signed while offline survives a closed page and sends itself on return", async t => {
  const table = await seated(t)
  const { tables, ana, a, b, id } = table
  await a.when(stream => stream.opponentSeated)
  ana.fault = () => "before"
  void ana.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(12) }).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 60))
  a.stop()
  // The page is gone. Only its storage remains.
  ana.end()
  const back = device(tables.handle, new Map(ana.storage))
  const again = follow(back.port, id)
  t.after(again.stop)
  const first = await again.when(() => true)
  assert.deepEqual(first.outbox, { seq: 0, seat: 0, moveData: byte(12) })
  const settled = await again.when(stream => stream.events.length === 1)
  assert.equal(settled.outbox, null)
  assert.equal((await b.when(stream => stream.events.length === 1)).events[0].moveData, byte(12))
  // The same turn cannot be signed twice with another move.
  await assert.rejects(back.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(3) }), /moved on/)
})

test("a pending move cannot be replaced by a second one for the same turn", async t => {
  const { ana, a, id } = await seated(t)
  await a.when(stream => stream.opponentSeated)
  ana.fault = method => method === "POST" ? "before" : null
  void ana.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(12) })
  await new Promise(resolve => setTimeout(resolve, 60))
  // Readings still arrive, so only the failed send can say that something is wrong.
  assert.ok(a.errors.length > 0, "a failed send was silent")
  await assert.rejects(ana.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(3) }), /already signed another move/)
  ana.fault = () => null
  ana.wake()
  assert.equal((await a.when(stream => stream.events.length === 1)).events[0].moveData, byte(12))
})

test("reading recovers after an outage and clears the warning even when nothing changed", async t => {
  const { ana, a, b, ben, id } = await seated(t)
  await a.when(stream => stream.opponentSeated)
  ana.fault = () => "before"
  ana.wake()
  while (a.errors.length === 0) await new Promise(resolve => setTimeout(resolve, 20))
  const recovered = new Promise(resolve => { const seen = a.latest(); const check = setInterval(() => { if (a.latest() !== seen) { clearInterval(check); resolve() } }, 5) })
  ana.fault = () => null
  ana.wake()
  const from = Date.now()
  await recovered
  assert.ok(Date.now() - from < 5000, "the warning outlived the outage")
  assert.equal(a.latest().events.length, 0)
  await ana.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(0) })
  await b.when(stream => stream.events.length === 1)
  assert.equal(ben.requests.filter(line => line.startsWith("POST")).length, 1)
})

test("the second seat goes to exactly one of many guests, and the rest can watch", async t => {
  const tables = await host(t)
  const { id } = await device(tables.handle).port.open("volley", 1)
  const guests = Array.from({ length: 8 }, () => device(tables.handle))
  const outcomes = await Promise.allSettled(guests.map(guest => guest.port.join(id)))
  const won = outcomes.flatMap((outcome, index) => outcome.status === "fulfilled" ? [index] : [])
  assert.equal(won.length, 1)
  assert.equal(outcomes[won[0]].value.seat, 0)
  for (const [index, outcome] of outcomes.entries()) if (index !== won[0]) assert.equal(outcome.reason.code, "full")
  const watcher = guests[(won[0] + 1) % 8]
  assert.deepEqual(await watcher.port.visit(id), { id, game: "volley", seat: null, open: false })
  assert.deepEqual(watcher.port.list(), [])
  await assert.rejects(watcher.port.submit({ matchId: "guest:" + id, seq: 0, seat: 0, moveData: byte(0) }), /no seat/)
  // Joining again from the winning device is a retry, not a second player.
  assert.equal((await guests[won[0]].port.join(id)).seat, 0)
})

test("a crowded table slows its extra readers down instead of answering them in a loop", async t => {
  const { opened, tables } = await seated(t)
  // The host lets 32 reads wait on one table and answers the rest at once.
  const crowd = Array.from({ length: 40 }, () => device(tables.handle))
  const views = crowd.map(one => follow(one.port, "guest:" + opened.id))
  t.after(() => { for (const view of views) view.stop() })
  await Promise.all(views.map(view => view.when(() => true)))
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.ok(Math.max(...crowd.map(one => one.requests.length)) <= 4, "a reader asked in a loop")
})

test("a request for a seat that never arrived does not lock the guest out", async t => {
  const tables = await host(t)
  const { id } = await device(tables.handle).port.open("volley", 0)
  const guest = device(tables.handle)
  guest.fault = method => method === "POST" ? "before" : null
  await assert.rejects(guest.port.join(id))
  const back = device(tables.handle, guest.storage)
  assert.deepEqual(await back.port.visit(id), { id, game: "volley", seat: null, open: true })
  assert.equal((await back.port.join(id)).seat, 1)
  // The answer is lost instead: the host seated this key, so the seat is simply there.
  const other = await device(tables.handle).port.open("volley", 0)
  const late = device(tables.handle)
  late.fault = method => method === "POST" ? "after" : null
  await assert.rejects(late.port.join(other.id))
  assert.equal((await device(tables.handle, late.storage).port.visit(other.id)).seat, 1)
})

test("two tabs that join at the same moment share one seat", async t => {
  const tables = await host(t)
  const { id } = await device(tables.handle).port.open("volley", 1)
  const storage = new Map(), first = device(tables.handle, storage), second = device(tables.handle, storage)
  const outcomes = await Promise.allSettled([first.port.join(id), second.port.join(id)])
  assert.deepEqual(outcomes.map(outcome => outcome.value?.seat), [0, 0])
  // The key in storage is the one the host seated.
  const view = follow(device(tables.handle, storage).port, "guest:" + id)
  t.after(view.stop)
  await view.when(stream => stream.opponentSeated)
  assert.deepEqual(view.errors, [])
})

test("opening many tables never throws away the seat at an unfinished one", async t => {
  const tables = await host(t), storage = new Map()
  const { id } = await device(tables.handle, storage).port.open("volley", 0)
  for (let at = 0; at < 30; at++) await device(tables.handle, storage).port.open("volley", 0)
  assert.equal((await device(tables.handle, storage).port.visit(id)).seat, 0)
})

test("a full storage does not swallow a move", async t => {
  const { tables, ana, a, b, id } = await seated(t)
  await a.when(stream => stream.opponentSeated)
  // From here on every write fails, as it does when the browser's quota is used up.
  ana.storage.set = () => ana.storage
  await ana.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(7) })
  assert.equal((await b.when(stream => stream.events.length === 1)).events[0].moveData, byte(7))
  assert.equal(JSON.parse((await tables.handle({ method: "GET", path: "/tables/" + id.slice(6), body: null })).body).events.length, 1)
})

test("a move signed while the last answer is still on its way is sent too", async t => {
  const { tables, ana, ben, a, b, id } = await seated(t)
  await a.when(stream => stream.opponentSeated)
  const gate = Promise.withResolvers()
  const real = tables.handle
  let held = false
  ana.reroute = async request => {
    const reply = await real(request)
    if (request.method === "POST" && !held) { held = true; await gate.promise }
    return reply
  }
  const first = ana.port.submit({ matchId: id, seq: 0, seat: 0, moveData: byte(0) })
  await a.when(stream => stream.events.length === 1)
  await b.when(stream => stream.events.length === 1)
  await ben.port.submit({ matchId: id, seq: 1, seat: 1, moveData: byte(1) })
  await a.when(stream => stream.events.length === 2)
  const third = ana.port.submit({ matchId: id, seq: 2, seat: 0, moveData: byte(6) })
  await new Promise(resolve => setTimeout(resolve, 100))
  gate.resolve()
  await Promise.all([first, third])
  assert.equal((await b.when(stream => stream.events.length === 3)).events[2].moveData, byte(6))
})

test("a rematch that names a table nobody opened is refused and leaves nothing behind", async t => {
  const table = await seated(t, "takeaway")
  await playOut(table, "takeaway")
  table.ana.reroute = async request => {
    const reply = await table.tables.handle(request)
    if (request.method !== "GET" || !request.path.includes(table.opened.id)) return reply
    const value = JSON.parse(reply.body)
    return { ...reply, body: JSON.stringify({ ...value, table: { ...value.table, next: "0x" + "77".repeat(16) }, rev: value.rev + 1 }) }
  }
  table.a.stop()
  const again = follow(table.ana.port, table.id)
  t.after(again.stop)
  await again.when(stream => stream.next !== null)
  await assert.rejects(table.ana.port.rematch(table.id), /rematch table is not there/)
  assert.equal(table.ana.port.list().length, 1)
})

test("a rematch swaps the seats, and pressing it on both devices leads to one table", async t => {
  const table = await seated(t, "takeaway")
  await playOut(table, "takeaway")
  const [first, second] = await Promise.all([table.ana.port.rematch(table.id), table.ben.port.rematch(table.id)])
  assert.equal(first.id, second.id)
  assert.deepEqual([first.seat, second.seat], [1, 0])
  // The table that lost the race is gone from both lists.
  for (const one of [table.ana, table.ben]) assert.deepEqual(one.port.list().filter(row => !row.finished).map(row => row.id), [first.id])
  const id = "guest:" + first.id
  const next = { ana: table.ben, ben: table.ana, id, a: follow(table.ben.port, id), b: follow(table.ana.port, id) }
  t.after(() => { next.a.stop(); next.b.stop() })
  await playOut(next, "takeaway")
  // Nobody who watched the first match can take a seat at the second.
  await assert.rejects(device(table.tables.handle).port.join(first.id), error => error.code === "full")
})

test("the host refuses forged, early and malformed requests without changing the table", async t => {
  const { tables, id, a, opened } = await seated(t)
  const at = path => "/tables/" + opened.id + path
  const send = (method, path, body) => tables.handle({ method, path, body: body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body) })
  await a.when(stream => stream.opponentSeated)
  const before = await send("GET", at(""))
  const move = { turn: 1, previous: "0x" + "00".repeat(32), seat: 0, data: "0x00", stateHash: "0x" + "00".repeat(32), result: 0, signature: "0x" + "11".repeat(65) }
  const next = "0x" + "ab".repeat(16)
  for (const [status, ...request] of [
    [400, "POST", at("/events"), "not json"], [400, "POST", at("/events"), {}], [400, "POST", at("/events"), { ...move, extra: 1 }],
    [422, "POST", at("/events"), move], [409, "POST", at("/events"), { ...move, turn: 2 }], [413, "POST", at("/events"), " ".repeat(4000)],
    [409, "POST", at("/rematch"), { next, seat: 0, signature: move.signature }], [400, "POST", at("/rematch"), { next: opened.id, seat: 0, signature: move.signature }],
    [409, "POST", at("/join"), { player: "0x" + "12".repeat(20) }], [400, "POST", at("/join"), { player: "ana" }], [400, "POST", at("/join"), undefined],
    [409, "PUT", at(""), { rulesHash: games.volley.hash, seat: 0, player: "0x" + "12".repeat(20) }],
    [404, "PUT", "/tables/" + next, { rulesHash: "0x" + "12".repeat(32), seat: 0, player: "0x" + "12".repeat(20) }],
    [400, "PUT", "/tables/" + next, { rulesHash: games.volley.hash, seat: 2, player: "0x" + "12".repeat(20) }],
    [404, "GET", "/tables/" + next], [404, "GET", "/tables/1"], [405, "DELETE", at("")]
  ]) {
    const reply = await send(...request)
    // A move for a future turn fails on its head link, which is a rejected move.
    assert.ok(reply.status === status || (status === 409 && reply.status === 422), `${request.slice(0, 2)} ${reply.status} ${reply.body}`)
    assert.equal(typeof JSON.parse(reply.body).message, "string")
  }
  assert.deepEqual(await send("GET", at("")), before)
  assert.equal(id, a.latest().matchId)
})

test("a host that rewrites a player, a move or the history is caught", async t => {
  const tables = await host(t)
  let rewrite = value => value
  const proxy = async request => {
    const reply = await tables.handle(request)
    return request.method === "GET" && reply.status === 200 ? { ...reply, body: JSON.stringify(rewrite(JSON.parse(reply.body))) } : reply
  }
  const ana = device(proxy), ben = device(tables.handle)
  const { id } = await ana.port.open("volley", 0)
  await ben.port.join(id)
  const match = "guest:" + id
  const first = follow(ana.port, match)
  await first.when(stream => stream.opponentSeated)
  await ana.port.submit({ matchId: match, seq: 0, seat: 0, moveData: byte(0) })
  await first.when(stream => stream.events.length === 1)
  first.stop()
  const stranger = "0x" + "12".repeat(20)
  for (const [change, code] of [
    [value => ({ ...value, table: { ...value.table, seats: [value.table.seats[0], stranger] } }), /changed a player/],
    [value => ({ ...value, table: { ...value.table, seats: [stranger, value.table.seats[1]] } }), /another key/],
    [value => ({ ...value, events: [] }), /changed or lost/],
    [value => ({ ...value, events: [{ ...value.events[0], signature: "0x" + "22".repeat(65) }] }), /changed or lost/],
    [value => ({ ...value, table: { ...value.table, rulesHash: "0x" + "12".repeat(32) } }), /does not have/]
  ]) {
    rewrite = change
    const view = follow(ana.port, match)
    while (view.errors.length === 0) await new Promise(resolve => setTimeout(resolve, 10))
    view.stop()
    assert.match(view.errors[0].message, code)
    assert.equal(view.latest().events.length, 1)
  }
})

test("tables survive a host restart, and unknown links say what happened", async t => {
  const directory = await mkdtemp(join(tmpdir(), "arcade-guest-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let tables = await openGuestTables(directory)
  const handle = request => tables.handle(request)
  const table = await seated(t, "volley", { handle })
  await playOut(table, "volley", 5)
  table.a.stop(); table.b.stop()
  // Let the readers that wait on the old host finish before it closes.
  await table.ana.port.submit({ matchId: table.id, seq: 5, ...await (async () => {
    const { seat, moves } = await legal("volley", table.a.latest().events)
    return { seat, moveData: byte(moves[0]) }
  })() }).catch(() => {})
  await tables.close()
  tables = await openGuestTables(directory)
  t.after(() => tables.close())
  const reading = JSON.parse((await handle({ method: "GET", path: "/tables/" + table.opened.id, body: null })).body)
  assert.ok(reading.events.length >= 5)
  await assert.rejects(device(handle).port.visit("0x" + "ef".repeat(16)), /closed or the link is incomplete/)
})

test("a host that stops between the second seat and the opening repairs the table on the next move", async t => {
  let fail = false
  const tables = await openGuestTables(null, events => ({ ...events, create: (...call) => {
    if (!fail) return events.create(...call)
    fail = false
    return Effect.die(new Error("storage stopped"))
  } }))
  t.after(() => tables.close())
  const ana = device(tables.handle), ben = device(tables.handle)
  const { id } = await ana.port.open("volley", 0)
  fail = true
  await assert.rejects(ben.port.join(id))
  assert.equal((await device(tables.handle, ben.storage).port.visit(id)).seat, 1)
  const a = follow(ana.port, "guest:" + id)
  t.after(a.stop)
  await a.when(stream => stream.opponentSeated)
  await ana.port.submit({ matchId: "guest:" + id, seq: 0, seat: 0, moveData: byte(4) })
  assert.equal((await a.when(stream => stream.events.length === 1)).events[0].moveData, byte(4))
})

test("the standalone crypto matches published vectors", () => {
  assert.equal(keccak256(Buffer.from("")).toString("hex"), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470")
  assert.equal(keccak256(Buffer.alloc(136, 0x61)).toString("hex"), "a6c4d403279fe3e0af03729caada8374b5ca54d8065329a3ebcaeb4b60aa386e")
  assert.equal(recover(Buffer.alloc(32), Buffer.alloc(65)), null)
})

test("the link of a rematch opens the seat it was made for, on that device only", async t => {
  const table = await seated(t, "takeaway")
  await playOut(table, "takeaway")
  const { id } = await table.ana.port.rematch(table.id)
  // Ben never saw the button. He opens the address Ana sent.
  assert.deepEqual(await table.ben.port.visit(id), { id, game: "takeaway", seat: 0, open: false })
  assert.deepEqual(await device(table.tables.handle).port.visit(id), { id, game: "takeaway", seat: null, open: false })
  const ben = follow(table.ben.port, "guest:" + id)
  t.after(() => ben.stop())
  await ben.when(stream => stream.opponentSeated)
  await table.ben.port.submit({ matchId: "guest:" + id, seq: 0, seat: 0, moveData: "0x01" })
  await ben.when(stream => stream.events.length === 1)
})
