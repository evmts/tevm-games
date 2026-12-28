import assert from "node:assert/strict"
import { once } from "node:events"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"
import { createAuthority, createReplica, fateOf } from "../sync/sync.mjs"
import { alternating, createWorld } from "./support/sync-world.mjs"

const statuses = (view) => view.moves.map((move) => move.status)
const kinds = (view) => view.outcomes.map((outcome) => outcome.kind)
const never = { request: null, reply: null }
const refused = { request: null, reply: 1 }
const good = { request: 1, reply: 1 }

test("a move is on the board before play returns, then confirmed", async () => {
  const world = createWorld()
  const alice = world.open("alice", { seat: 0 })
  await world.run(10)
  assert.equal(world.play("alice", "a").ok, true)
  assert.deepEqual(alice.view().state, ["a"])
  assert.deepEqual(alice.view().confirmed, [])
  assert.deepEqual(statuses(alice.view()), ["sending"])
  await world.run(3)
  assert.deepEqual(statuses(alice.view()), ["confirmed"])
  world.assertConverged()
})

test("a move the rules refuse is never played", async () => {
  const world = createWorld()
  const bob = world.open("bob", { seat: 1 })
  await world.run(10)
  assert.deepEqual(world.play("bob", "b"), { ok: false, reason: "illegal", message: "Seat 0 moves next." })
  assert.deepEqual(bob.view().moves, [])
})

test("a lost answer is not a lost move", async () => {
  const world = createWorld()
  const alice = world.open("alice", { seat: 0 })
  await world.run(10)
  world.setRoute((kind) => kind === "push" ? { request: 1, reply: null } : never)
  world.play("alice", "a")
  await world.run(10_010)
  assert.deepEqual(statuses(alice.view()), ["undelivered"])
  assert.equal(world.authority.pull().length, 1)
  world.setRoute(() => good)
  await world.run(60_000)
  assert.deepEqual(statuses(alice.view()), ["confirmed"])
  assert.deepEqual(alice.view().outcomes, [])
  assert.equal(world.authority.pull().length, 1)
})

test("a second move cannot take the turn of an undecided one", async () => {
  const world = createWorld({ route: () => refused })
  const alice = world.open("alice", { seat: 0 })
  await world.run(10)
  world.play("alice", "first")
  await world.run(100)
  assert.equal(world.play("alice", "second").reason, "illegal")
  world.setRoute(() => good)
  await world.run(60_000)
  assert.deepEqual(alice.view().state, ["first"])
})

test("a reload offline shows the board and the waiting move, and sends it later", async () => {
  const world = createWorld()
  world.open("alice", { seat: 0 })
  world.open("bob", { seat: 1 })
  await world.run(10)
  world.play("alice", "a")
  await world.run(3000)
  world.play("bob", "b")
  await world.run(3000)
  world.setRoute(() => refused)
  world.play("alice", "c")
  await world.run(10)
  world.crash("alice")
  const again = world.open("alice-again", { device: "alice", seat: 0 })
  assert.deepEqual(again.view().state, ["a", "b", "c"])
  assert.deepEqual(statuses(again.view()), ["confirmed", "confirmed", "undelivered"])
  await world.run(20_000)
  assert.equal(again.view().link, "offline")
  world.setRoute(() => good)
  void again.sync()
  await world.run(60_000)
  world.assertConverged()
  assert.deepEqual(again.view().confirmed, ["a", "b", "c"])
})

test("a conflict names both moves and returns to the agreed board", async () => {
  const world = createWorld()
  const phone = world.open("phone", { seat: 0 })
  const laptop = world.open("laptop", { seat: 0 })
  await world.run(10)
  world.setRoute((_kind, device) => device === "phone" ? refused : good)
  world.play("phone", "from the phone")
  world.play("laptop", "from the laptop")
  await world.run(100)
  assert.deepEqual(phone.view().state, ["from the phone"])
  world.setRoute(() => good)
  await world.run(60_000)
  world.assertConverged()
  const [outcome] = phone.view().outcomes
  assert.equal(outcome.kind, "conflict")
  assert.equal(outcome.move.data, "from the phone")
  assert.equal(outcome.winner.data, "from the laptop")
  assert.deepEqual(laptop.view().outcomes, [])
  phone.dismiss()
  assert.deepEqual(phone.view().outcomes, [])
})

/** One seat plays as often as it likes. */
const solo = { initial: [], step: (state, _seat, data) => state.includes(data) ? { ok: false, reason: "Taken." } : { ok: true, state: [...state, data] } }

test("moves made after a losing move come back instead of being played on another board", async () => {
  const world = createWorld({ rules: solo })
  const phone = world.open("phone", { seat: 0 })
  world.open("laptop", { seat: 0 })
  await world.run(10)
  world.setRoute((_kind, device) => device === "phone" ? refused : good)
  for (const data of ["p1", "p2", "p3"]) world.play("phone", data)
  world.play("laptop", "l1")
  await world.run(100)
  world.setRoute(() => good)
  await world.run(60_000)
  world.assertConverged()
  assert.deepEqual(kinds(phone.view()), ["conflict", "dropped", "dropped"])
  assert.deepEqual(phone.view().state, ["l1"])
})

test("rebase plays independent moves again on the new board, in order", async () => {
  const world = createWorld({ rules: solo })
  const phone = world.open("phone", { seat: 0, rebase: () => true })
  world.open("laptop", { seat: 1 })
  await world.run(10)
  world.setRoute((_kind, device) => device === "phone" ? refused : good)
  const played = ["p1", "p2"].map((data) => world.play("phone", data).id)
  world.play("laptop", "l1")
  await world.run(100)
  world.setRoute(() => good)
  await world.run(60_000)
  world.assertConverged()
  assert.deepEqual(phone.view().state, ["l1", "p1", "p2"])
  assert.deepEqual(phone.view().outcomes, [])
  // An ID names one move at one turn, so a rebased move cannot keep the one it was sent with.
  assert.equal(phone.view().moves.some((move) => played.includes(move.id)), false)
})

test("a rebased move that is no longer legal is a conflict with a reason", async () => {
  const world = createWorld({ rules: solo })
  const phone = world.open("phone", { seat: 0, rebase: () => true })
  world.open("laptop", { seat: 1 })
  await world.run(10)
  world.setRoute((_kind, device) => device === "phone" ? refused : good)
  world.play("phone", "same cell")
  world.play("laptop", "same cell")
  await world.run(100)
  world.setRoute(() => good)
  await world.run(60_000)
  const [outcome] = phone.view().outcomes
  assert.deepEqual([outcome.kind, outcome.reason, outcome.winner.data], ["conflict", "Taken.", "same cell"])
})

test("two tabs of one player share one move per turn", async () => {
  const world = createWorld({ route: () => refused })
  world.open("one", { device: "alice", seat: 0 })
  const two = world.open("two", { device: "alice", seat: 0 })
  await world.run(10)
  assert.equal(world.play("one", "from one").ok, true)
  assert.equal(world.play("two", "from two").reason, "other-tab")
  assert.deepEqual(two.view().state, ["from one"])
  // The first tab dies. The second still delivers its move.
  world.crash("one")
  world.setRoute(() => good)
  await world.run(60_000)
  world.assertConverged()
  assert.deepEqual(two.view().confirmed, ["from one"])
})

test("a tab that only watches sends the move of a tab that died", async () => {
  const world = createWorld({ route: () => refused })
  world.open("one", { device: "alice", seat: 0 })
  const two = world.open("two", { device: "alice", seat: 0 })
  await world.run(10)
  world.play("one", "from one")
  await world.run(10)
  world.crash("one")
  world.setRoute(() => good)
  await world.run(60_000)
  world.assertConverged()
  assert.deepEqual(two.view().confirmed, ["from one"])
})

test("a refused play still shows what another tab learned", async () => {
  const world = createWorld()
  world.open("one", { device: "alice", seat: 0 })
  const two = world.open("two", { device: "alice", seat: 0 })
  await world.run(10)
  world.setRoute(() => refused)
  world.play("one", "a")
  assert.equal(world.play("two", "b").reason, "other-tab")
  await world.run(10)
  // The first tab reads the confirmation and saves it. The second has not read the log yet.
  world.tabs.get("one").replica.receive([{ id: two.view().moves[0].id, turn: 0, seat: 0, data: "a" }])
  assert.deepEqual(statuses(two.view()), ["undelivered"])
  assert.equal(world.play("two", "b").reason, "illegal")
  assert.deepEqual(statuses(two.view()), ["confirmed"])
})

test("signing: one prompt per move, however often it is sent", async () => {
  let prompts = 0
  const world = createWorld()
  const alice = world.open("alice", { seat: 0, sign: async (move) => { prompts++; return `signed ${move.data}` } })
  await world.run(10)
  world.setRoute(() => refused)
  world.play("alice", "a")
  assert.deepEqual(statuses(alice.view()), ["signing"])
  await world.run(50_000)
  assert.deepEqual(statuses(alice.view()), ["undelivered"])
  world.setRoute(() => good)
  await world.run(60_000)
  assert.equal(prompts, 1)
  assert.equal(world.authority.pull()[0].proof, "signed a")
})

test("a declined signature takes the move off the board and never sends it", async () => {
  const world = createWorld()
  const alice = world.open("alice", { seat: 0, sign: async () => { throw new Error("User rejected the request.") } })
  await world.run(10)
  world.play("alice", "a")
  await world.run(5000)
  assert.deepEqual(alice.view().state, [])
  assert.equal(alice.view().outcomes[0].kind, "declined")
  assert.equal(alice.view().outcomes[0].reason, "User rejected the request.")
  assert.equal(world.authority.pull().length, 0)
})

test("a signature that arrives after the turn was decided stays on the device", async () => {
  const wallet = Promise.withResolvers()
  const world = createWorld()
  const phone = world.open("phone", { seat: 0, sign: () => wallet.promise })
  world.open("laptop", { seat: 0 })
  await world.run(10)
  world.play("phone", "late")
  world.play("laptop", "early")
  await world.run(5000)
  assert.deepEqual(kinds(phone.view()), ["conflict"])
  let sent = 0
  world.setRoute((kind, device) => { if (kind === "push" && device === "phone") sent++; return good })
  wallet.resolve("too late")
  await world.run(5000)
  world.assertConverged()
  assert.equal(sent, 0)
  assert.deepEqual(kinds(phone.view()), ["conflict"])
})

test("two tabs that sign at once send one signature", async () => {
  const wallets = [Promise.withResolvers(), Promise.withResolvers()]
  const world = createWorld()
  const one = world.open("one", { device: "alice", seat: 0, sign: () => wallets[0].promise })
  const two = world.open("two", { device: "alice", seat: 0, sign: () => wallets[1].promise })
  await world.run(10)
  world.setRoute(() => refused)
  world.play("one", "x")
  world.play("two", "y")
  wallets[0].resolve("signature x")
  await flush()
  // Saving for any other reason must not erase the record of the first tab.
  two.dismiss()
  wallets[1].resolve("signature y")
  await flush()
  assert.deepEqual(two.view().outcomes.map(({ kind, reason }) => [kind, reason]), [["dropped", "Another tab already played this turn."]])
  assert.deepEqual(two.view().state, ["x"])
  world.setRoute(() => good)
  await world.run(60_000)
  world.assertConverged()
  assert.deepEqual(one.view().confirmed, ["x"])
})

test("a refusal by the authority is final and explained", async (t) => {
  const strict = createAuthority({ rules: { ...alternating, step: () => ({ ok: false, reason: "This table is closed." }) } })
  const replica = createReplica({ rules: alternating, seat: 0, transport: { push: async (move) => strict.push(move), pull: async () => [] } })
  t.after(() => replica.close())
  await replica.start()
  replica.play("a")
  await flush()
  assert.deepEqual(replica.view().state, [])
  assert.deepEqual([replica.view().outcomes[0].kind, replica.view().outcomes[0].reason], ["refused", "This table is closed."])
})

const event = (turn, data, id = data) => ({ id, turn, seat: turn % 2, data })

test("an old answer that arrives late changes nothing", async () => {
  const world = createWorld({ route: () => never })
  const alice = world.open("alice", { seat: 0 })
  alice.receive([event(0, "a"), event(1, "b")])
  alice.receive([event(0, "a")])
  assert.deepEqual(alice.view().state, ["a", "b"])
  assert.equal(alice.view().broken, null)
})

for (const [label, log, reason] of [
  ["rewrites a confirmed turn", [event(0, "a", "other")], /Turn 0 changed/],
  ["skips a turn", [event(0, "a"), event(2, "c")], /Turn 1 is missing/],
  ["breaks the rules", [event(0, "a"), event(1, "illegal")], /Turn 1 does not follow the rules/]
]) {
  test(`a log that ${label} stops the replica on the last checked board`, () => {
    const world = createWorld({ route: () => never })
    const alice = world.open("alice", { seat: 0 })
    alice.receive([event(0, "a")])
    alice.receive(log)
    assert.match(alice.view().broken, reason)
    assert.deepEqual(alice.view().confirmed, ["a"])
    assert.equal(world.play("alice", "x").reason, "broken")
    assert.deepEqual(world.timers().filter((timer) => timer.at < 1000), [])
  })
}

test("a log shorter than what is confirmed is reported and changes nothing", async () => {
  const world = createWorld()
  const alice = world.open("alice", { seat: 0 })
  alice.receive([event(0, "a"), event(1, "b")])
  world.play("alice", "c")
  await world.run(3000)
  assert.equal(alice.view().link, "behind")
  assert.equal(alice.view().broken, null)
  assert.deepEqual(alice.view().state, ["a", "b", "c"])
  // The authority gets its log back. The waiting move goes in.
  world.authority.push(event(0, "a"))
  world.authority.push(event(1, "b"))
  await world.run(60_000)
  world.assertConverged()
  assert.deepEqual(alice.view().confirmed, ["a", "b", "c"])
})

test("rules that throw refuse the move, and a thrown log event is not an outage", async () => {
  const world = createWorld({ route: () => never, rules: { initial: [], step: (state, _seat, data) => { if (data.deep.value) return { ok: true, state: [...state, 1] } } } })
  const alice = world.open("alice", { seat: 0 })
  assert.equal(world.play("alice", {}).reason, "illegal")
  alice.receive([event(0, null)])
  assert.match(alice.view().broken, /Turn 0 does not follow the rules/)
})

test("a listener that throws does not stop the match", async () => {
  const world = createWorld()
  const alice = world.open("alice", { seat: 0 })
  const thrown = once(process, "uncaughtException")
  const stop = alice.subscribe(() => { throw new Error("page fault") })
  // Node's test runner also listens for uncaught errors. Take this one before it does.
  const others = process.listeners("uncaughtException").slice(0, -1)
  for (const other of others) process.off("uncaughtException", other)
  assert.equal(world.play("alice", "a").ok, true)
  assert.equal((await thrown)[0].message, "page fault")
  for (const other of others) process.on("uncaughtException", other)
  stop()
  await world.run(3000)
  world.assertConverged()
})

test("data changed after play does not change the move", async () => {
  const world = createWorld()
  const alice = world.open("alice", { seat: 0 })
  await world.run(10)
  const data = { to: "a" }
  world.play("alice", data)
  data.to = "b"
  await world.run(10)
  assert.deepEqual(world.authority.pull()[0].data, { to: "a" })
  assert.deepEqual(alice.view().confirmed, [{ to: "a" }])
})

test("close leaves nothing scheduled", async () => {
  const world = createWorld({ route: () => never })
  const alice = world.open("alice", { seat: 0 })
  world.play("alice", "a")
  await flush()
  assert.ok(world.timers().length > 0)
  alice.close()
  await flush()
  assert.deepEqual(world.timers(), [])
  assert.equal(alice.play("b").reason, "closed")
})

test("the authority refuses what is not a move", () => {
  const authority = createAuthority({ rules: alternating })
  for (const bad of [null, "x", {}, { turn: -1, seat: 0 }, { turn: 0.5, seat: 0 }, { turn: 0, seat: "0" }]) {
    assert.equal(authority.push(bad).status, "refused")
  }
  assert.deepEqual(authority.pull(), [])
})

test("storage that fails is reported and does not block play", async () => {
  const world = createWorld()
  const alice = world.open("alice", { seat: 0 })
  await world.run(10)
  assert.equal(alice.view().durable, true)
  world.disks.get("alice").full = true
  assert.equal(world.play("alice", "a").ok, true)
  assert.equal(alice.view().durable, false)
  await world.run(5000)
  world.assertConverged()
})

for (const text of ["", "null", "{", "[]", '{"version":2}', '{"version":1,"log":[],"open":[{"id":"x","turn":4,"seat":0}],"outcomes":[]}',
  '{"version":1,"log":[],"open":[{"id":"x","turn":0,"seat":1,"data":"a"}],"outcomes":[]}']) {
  test(`damaged storage is ignored: ${text || "empty"}`, async () => {
    const world = createWorld()
    world.disks.set("alice", { text, full: false })
    const alice = world.open("alice", { seat: 0 })
    await world.run(10)
    assert.deepEqual(alice.view().moves, [])
    assert.equal(world.play("alice", "a").ok, true)
    await world.run(10)
    world.assertConverged()
  })
}

test("retries back off, stop at the limit, and restart at once when the link returns", async () => {
  const world = createWorld({ route: () => refused })
  const attempts = []
  let clock = 0
  world.open("alice", { seat: 0, poll: 1000, maxDelay: 8000 })
  world.setRoute((kind) => { if (kind === "pull") attempts.push(clock); return refused })
  for (; clock < 60_000; clock += 100) await world.run(100)
  const gaps = attempts.slice(1).map((at, index) => at - attempts[index])
  assert.ok(gaps.at(-1) >= 7900 && gaps.at(-1) <= 8200, gaps.join())
  assert.ok(attempts.length < 15)
})

test("the first read that succeeds sends the waiting move without waiting for its own delay", async () => {
  // Several outage lengths, so that a timer that happens to be due cannot pass for the rule.
  for (let outage = 40_000; outage < 52_000; outage += 1000) {
    const world = createWorld({ route: () => refused })
    world.open("alice", { seat: 0 })
    // Reads have failed for a while before the first push, so the two delays are out of step.
    await world.run(20_000)
    world.play("alice", "a")
    await world.run(outage)
    const asked = []
    world.setRoute((kind) => {
      if (kind !== "pull" && kind !== "push") return good
      const back = kind === "pull" || asked.includes("pull")
      if (back) asked.push(kind)
      return back ? good : refused
    })
    await world.run(60_000)
    assert.deepEqual(asked.slice(0, 2), ["pull", "push"])
  }
})

test("an authority restored from its log continues it, and refuses a damaged one", () => {
  const authority = createAuthority({ rules: alternating, log: [event(0, "a")] })
  assert.deepEqual(authority.push(event(0, "a")), { status: "duplicate" })
  assert.deepEqual(authority.push(event(0, "z")), { status: "conflict" })
  assert.deepEqual(authority.push(event(2, "c")), { status: "ahead" })
  assert.deepEqual(authority.push(event(1, "illegal")), { status: "refused", reason: "That move is illegal." })
  assert.deepEqual(authority.push(event(1, "b")), { status: "appended" })
  assert.deepEqual(authority.state(), ["a", "b"])
  assert.throws(() => createAuthority({ rules: alternating, log: [event(0, "illegal")] }), /Saved turn 0 does not replay/)
})

test("fateOf reads the log and nothing else", () => {
  const move = event(1, "b")
  assert.deepEqual(fateOf(move, [event(0, "a")]), { kind: "open" })
  assert.deepEqual(fateOf(move, [event(0, "a"), move]), { kind: "confirmed" })
  assert.deepEqual(fateOf(move, [event(0, "a"), event(1, "x")]), { kind: "conflict", winner: event(1, "x") })
})

test("a signed move cannot be configured to rebase", () => {
  assert.throws(() => createReplica({ rules: alternating, seat: 0, transport: {}, sign: async () => "", rebase: () => true }), /cannot be rebased/)
})
