import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"
import { subscribeLive } from "../src/subscribeLive.ts"
import { ArcadeStore } from "../src/state/store.ts"

const matchId = "round-1"
const initial = { matchId, opponentSeated: true, events: [] }
const move = { seq: 0, seat: 0, moveData: "0x02", signature: "0x01" }

async function fixture(engine = {}) {
  let deliver, fail
  const store = new ArcadeStore({
    agent: { games: async () => [], endpoint: async () => null },
    lobbies: { list: async () => [] },
    engine: {
      initial: async game => game === "takeaway" ? "0x0d00" : "0x000000000000000000",
      step: async () => ({ ok: true, state: "0x0b01" }),
      result: async () => 0,
      ...engine
    },
    matches: {
      watch(_id, stream, error) {
        deliver = stream
        fail = error
        return () => {}
      },
      submit: async () => { throw new Error("move declined") }
    }
  }, {
    readStorage: key => key === "arcade.seat" ? JSON.stringify({ matchId, game: "takeaway", seat: 0 }) : null,
    applyTheme() {}, writeStorage() {}
  })
  await store.start()
  return {
    store, table: () => store.snapshot().table,
    fail: () => fail(new Error("relay offline")),
    emit: async (stream = initial) => { deliver(stream); await flush() }
  }
}

for (const [label, update, phase, remaining] of [
  ["unchanged board", initial, "playing", 13],
  ["waiting room", { ...initial, opponentSeated: false }, "waiting", 13],
  ["new move", { ...initial, events: [move] }, "playing", 11]
]) {
  test("recovery clears the interruption on " + label, async () => {
    const f = await fixture()
    await f.emit({ ...initial, opponentSeated: update.opponentSeated })
    f.fail()
    assert.match(f.table().error, /relay offline/)
    await f.emit(update)
    assert.equal(f.table().phase, phase)
    assert.equal(f.table().remaining, remaining)
    assert.equal(f.table().error, null)
  })
}

test("an unrelated stream cannot signal recovery", async () => {
  const f = await fixture()
  f.fail()
  await f.emit({ ...initial, matchId: "other" })
  assert.match(f.table().error, /relay offline/)
})

test("a connection error during replay survives the older delivery", async () => {
  const gate = Promise.withResolvers()
  const f = await fixture({ result: () => gate.promise })
  await f.emit()
  f.fail()
  gate.resolve(0)
  await flush()
  assert.equal(f.table().phase, "playing")
  assert.match(f.table().error, /relay offline/)
  await f.emit()
  assert.equal(f.table().error, null)
})

test("a refused move remains visible after the relay recovers", async () => {
  const f = await fixture()
  await f.emit()
  await f.store.playMove(2)
  assert.match(f.table().error, /move declined/)
  f.fail()
  await f.emit()
  assert.match(f.table().error, /move declined/)
})

test("a later disconnect cannot hide a terminal replay error", async () => {
  const f = await fixture()
  await f.emit({ ...initial, events: [{ ...move, seq: 2 }] })
  f.fail()
  await f.emit()
  assert.equal(f.table().phase, "failed")
  assert.match(f.table().error, /out of order/)
})


test("leaving a saved seat ignores an old stream and its errors", async () => {
  const f = await fixture()
  f.fail()
  f.store.dispatch({ kind: "leave-table" })
  await f.emit()
  f.fail()
  assert.equal(f.table(), null)
})

test("repeated recovery reuses the confirmed prefix without replaying the move", async () => {
  let steps = 0
  const f = await fixture({ step: async () => { steps++; return { ok: true, state: "0x0b01" } } })
  for (let n = 0; n < 3; n++) {
    f.fail()
    await f.emit({ ...initial, events: [{ ...move }] })
    assert.equal(f.table().moves.length, 1)
    assert.equal(f.table().error, null)
  }
  assert.equal(steps, 1)
})

test("an invalid move on recovery replaces the connection alert with the replay error", async () => {
  const f = await fixture({ step: async () => ({ ok: false, reason: "illegal" }) })
  f.fail()
  await f.emit({ ...initial, events: [move] })
  assert.equal(f.table().phase, "failed")
  assert.match(f.table().error, /illegal/)
})

const clock = t => t.mock.timers.enable({ apis: ["setTimeout"] })
const tick = async (t, ms) => { t.mock.timers.tick(ms); await flush() }

test("an initial outage retries once per interval and starts one watcher", async t => {
  clock(t)
  let attempts = 0
  const received = [], errors = []
  const stop = subscribeLive(async () => {
    if (++attempts === 1) throw new Error("offline")
    return { watch(id, stream) {
      stream({ ...initial, matchId: id })
      return () => {}
    } }
  }, matchId, s => received.push(s), e => errors.push(e.message))
  await flush()
  assert.deepEqual(errors, ["offline"])
  await tick(t, 999)
  assert.equal(attempts, 1)
  await tick(t, 1)
  assert.deepEqual(received, [initial])
  await tick(t, 60000)
  assert.equal(attempts, 2)
  stop()
})

test("retry delay doubles and stays bounded while offline", async t => {
  clock(t)
  let errors = 0
  const stop = subscribeLive(async () => { throw new Error("offline") }, matchId, assert.fail, () => errors++)
  await flush()
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const before = errors
    await tick(t, delay - 1)
    assert.equal(errors, before)
    await tick(t, 1)
    assert.equal(errors, before + 1)
  }
  stop()
  await tick(t, 60000)
  assert.equal(errors, 8)
})

test("leaving during a retry suppresses a late connection", async t => {
  clock(t)
  const pending = Promise.withResolvers()
  let attempts = 0, watches = 0
  const stop = subscribeLive(async () => {
    if (++attempts === 1) throw new Error("offline")
    return pending.promise
  }, matchId, assert.fail, () => {})
  await flush()
  await tick(t, 1000)
  stop()
  pending.resolve({ watch() { watches++; return () => {} } })
  await flush()
  assert.equal(attempts, 2)
  assert.equal(watches, 0)
})

test("a cancelled connection cannot report a late failure or schedule another try", async t => {
  clock(t)
  const pending = Promise.withResolvers()
  let attempts = 0, errors = 0
  const stop = subscribeLive(() => { attempts++; return pending.promise }, matchId, assert.fail, () => errors++)
  stop()
  pending.reject(new Error("late"))
  await flush()
  await tick(t, 60000)
  assert.deepEqual([attempts, errors], [1, 0])
})

test("stopping is idempotent and ignores late poll callbacks", async () => {
  let stopped = 0, delivered = 0, errors = 0, late
  const stop = subscribeLive(async () => ({
    watch(id, stream, fail) {
      late = () => { stream(initial); fail(new Error("late")) }
      return () => stopped++
    }
  }), matchId, () => delivered++, () => errors++)
  await flush()
  stop()
  stop()
  late()
  assert.deepEqual([stopped, delivered, errors], [1, 0, 0])
})

test("a polling error does not create a second subscription", async t => {
  clock(t)
  let attempts = 0, errors = 0
  const stop = subscribeLive(async () => {
    attempts++
    return { watch(id, stream, fail) { fail(new Error("interrupted")); return () => {} } }
  }, matchId, assert.fail, () => errors++)
  await flush()
  await tick(t, 30000)
  assert.deepEqual([attempts, errors], [1, 1])
  stop()
})

test("a slow initial handshake never creates parallel watchers", async t => {
  clock(t)
  const pending = Promise.withResolvers()
  let attempts = 0
  const stop = subscribeLive(() => { attempts++; return pending.promise }, matchId, assert.fail, assert.fail)
  await tick(t, 120000)
  assert.equal(attempts, 1)
  stop()
  pending.resolve({ watch: assert.fail })
  await flush()
})

test("closing from the first synchronous delivery disposes the new watcher", async () => {
  let stopped = 0
  const stop = subscribeLive(async () => ({
    watch(id, stream) {
      stream(initial)
      return () => stopped++
    }
  }), matchId, () => stop(), assert.fail)
  await flush()
  assert.equal(stopped, 1)
})

test("closing from a failed attempt prevents a queued retry", async t => {
  clock(t)
  let attempts = 0
  const stop = subscribeLive(async () => { attempts++; throw new Error("offline") }, matchId, assert.fail, () => stop())
  await flush()
  await tick(t, 60000)
  assert.equal(attempts, 1)
})

test("a synchronous failure while opening a watch can recover", async t => {
  clock(t)
  const observations = []
  const stop = subscribeLive(async () => ({
    watch(id, stream) {
      if (!observations.length) throw new Error("opening failed")
      stream(initial)
      return () => {}
    }
  }), matchId, s => observations.push(s.matchId), e => observations.push(e.message))
  await flush()
  await tick(t, 1000)
  assert.deepEqual(observations, ["opening failed", matchId])
  stop()
})

/** A device with two paid seats and an unfinished practice game. */
async function twoSeats() {
  const seats = ["8453:0x" + "11".repeat(20) + ":1", "8453:0x" + "11".repeat(20) + ":2"]
  const storage = new Map([
    ["arcade.wallet-seats.v1", JSON.stringify(seats.map(id => ({ matchId: id, game: "takeaway", seat: 0 })))],
    ["arcade.practice.v1", JSON.stringify({ game: "takeaway", moves: [] })]
  ])
  const watched = []
  let deliver
  const store = new ArcadeStore({
    agent: { games: async () => [], endpoint: async () => null },
    lobbies: { list: async () => [] },
    engine: { initial: async () => "0x0d00", step: async () => ({ ok: true, state: "0x0b01" }), result: async () => 0 },
    matches: { watch: (id, stream) => { watched.push(id); deliver = stream; return () => {} }, submit: async () => {} }
  }, {
    readStorage: key => storage.get(key) ?? null, applyTheme() {},
    writeStorage: (key, value) => { value === null ? storage.delete(key) : storage.set(key, value) }
  })
  await store.start()
  await flush()
  const resume = async at => {
    store.dispatch({ lobbyId: seats[at], action: "", game: "takeaway", route: "games", move: 0, theme: "system", kind: "resume-seat" })
    await flush()
    deliver?.({ matchId: seats[at], opponentSeated: true, events: [] })
    await flush()
    return store.snapshot()
  }
  return { seats, storage, watched, resume }
}

test("resuming another paid seat does not drop the table in play", async () => {
  const f = await twoSeats()
  assert.equal((await f.resume(0)).table.matchId, f.seats[0])
  const view = await f.resume(1)
  assert.equal(view.table.matchId, f.seats[0])
  assert.equal(view.notice, "Leave your live table before opening another one.")
  // The seat already on screen is not a conflict.
  assert.equal((await f.resume(0)).table.matchId, f.seats[0])
  assert.deepEqual(f.watched, [f.seats[0]])
})

test("opening a paid seat keeps the unfinished practice game", async () => {
  const f = await twoSeats()
  const practice = f.storage.get("arcade.practice.v1")
  assert.ok(practice)
  await f.resume(0)
  assert.equal(f.storage.get("arcade.practice.v1"), practice)
})
