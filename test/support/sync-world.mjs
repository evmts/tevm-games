// A match under full control of the test: virtual time, a hostile network, several tabs and
// crashes. Nothing here waits for a real clock, so one seed or one choice list is one exact run.
import assert from "node:assert/strict"
import { setImmediate as flush } from "node:timers/promises"
import { createAuthority, createReplica } from "../../sync/sync.mjs"

/** Seats alternate. The state is the list of moves, so any reordering or loss is visible. */
export const alternating = {
  initial: [],
  step: (state, seat, data) => state.length % 2 !== seat
    ? { ok: false, reason: `Seat ${state.length % 2} moves next.` }
    : data === "illegal" ? { ok: false, reason: "That move is illegal." } : { ok: true, state: [...state, data] }
}

/** Any seat may move at any time, so one player can have several moves on their way. */
export const anySeat = {
  initial: [],
  step: (state, seat, data) => data === "illegal" ? { ok: false, reason: "That move is illegal." } : { ok: true, state: [...state, data] }
}

/** A rebased move keeps its first ID and gains its new turn: `id#7`. */
const rootOf = (id) => id.replace(/#\d+$/, "")

const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

/** mulberry32. */
export function randomFrom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * `route(kind, device, attempt)` decides the fate of each request: the delays of the request and
 * of its answer, `null` for a message that is lost, and `twice` for a request delivered two times.
 * `storageFails(kind)` makes one read or write of the disk throw. A tab whose save failed cannot be seen by
 * another tab, so two of them may then send different moves for one turn. Every other promise still holds.
 */
export function createWorld({ rules = alternating, route = () => ({ request: 1, reply: 1 }), storageFails } = {}) {
  let now = 0
  let order = 0
  let ids = 0
  let timers = []
  const authority = createAuthority({ rules })
  /** Every move that reached the authority, by device and turn. */
  const arrived = new Map()
  const tabs = new Map()
  const disks = new Map()
  /** Every move that a device played and did not lose while its wallet was open. */
  const history = new Map()
  const faults = []

  function schedule(run, ms, label = "timer") {
    const timer = { at: now + ms, order: order++, run, label }
    timers.push(timer)
    return () => { timers = timers.filter((other) => other !== timer) }
  }

  function arrive(device, move) {
    const key = `${device}:${move.turn}`
    const seen = arrived.get(key) ?? arrived.set(key, new Set()).get(key)
    seen.add(move.id)
    if (!storageFails) assert.equal(seen.size, 1, `${device} sent two different moves for turn ${move.turn}`)
    return authority.push(clone(move))
  }

  function request(kind, device, serve, about = "") {
    return new Promise((resolve, reject) => {
      const path = route(kind, device)
      if (path.request === null) {
        if (path.reply !== null) schedule(() => reject(new Error("offline")), path.reply, `${device} ${kind} fails`)
        return
      }
      for (const extra of path.twice ? [0, 7] : [0]) {
        schedule(() => {
          const reply = clone(serve())
          if (path.reply !== null) schedule(() => resolve(reply), path.reply, `${device} ${kind} answer ${JSON.stringify(reply)}`)
        }, path.request + extra, `${device} ${kind} request ${about}`)
      }
    })
  }

  /** Open a page. Tabs with the same device share one disk, as tabs share localStorage. */
  function open(name, { device = name, seat, sign, rebase, disk = true, ...options }) {
    if (!disks.has(device)) disks.set(device, { text: null, full: false })
    const saved = disks.get(device)
    const replica = createReplica({
      rules, seat, sign, rebase, schedule,
      random: () => 0, newId: () => `${name}${++ids}`,
      storage: disk ? {
        read: () => { if (storageFails?.("read")) throw new Error("blocked"); return saved.text },
        write: (text) => { if (saved.full || storageFails?.("write")) throw new Error("quota"); saved.text = text }
      } : undefined,
      transport: {
        push: (move) => request("push", device, () => arrive(device, move), move.id),
        // A lagging copy of the log: old, but never wrong.
        pull: () => request("pull", device, () => authority.pull().slice(0, authority.pull().length - (route("lag", device).stale ?? 0)))
      },
      ...options
    })
    const tab = { name, device, replica, played: [] }
    const check = (view) => {
      const states = [view.confirmed, view.state]
      const expected = [view.moves.filter((move) => move.status === "confirmed"), view.moves]
        .map((moves) => moves.reduce((state, move) => rules.step(state, move.seat, move.data).state, rules.initial))
      assert.deepEqual(states, expected, "the shown board is not the replay of the shown moves")
      assert.deepEqual(view.moves.map((move) => move.turn), view.moves.map((_, turn) => turn))
    }
    replica.subscribe((view) => { try { check(view) } catch (cause) { faults.push(cause) } })
    tabs.set(name, tab)
    void replica.start()
    return replica
  }

  function play(name, data) {
    const tab = tabs.get(name)
    const before = tab.replica.view()
    const answer = tab.replica.play(data)
    if (answer.ok) {
      tab.played.push({ id: answer.id, data })
      history.set(answer.id, { device: tab.device, data })
      assert.equal(tab.replica.view().moves.length, before.moves.length + 1, "the move is not visible at once")
    }
    return answer
  }

  /** The page dies without a goodbye. Its disk survives, and so do requests already on their way. */
  function crash(name) {
    const { replica, device } = tabs.get(name)
    // The page warned that a reload would forget what it could not save.
    if (!replica.view().durable) {
      for (const [id, move] of history) if (move.device === device && !disks.get(device).text?.includes(id)) history.delete(id)
    }
    // A move that was not signed yet never left the page and is not saved.
    for (const move of replica.view().moves) if (move.status === "signing") history.delete(move.id)
    replica.close()
    tabs.delete(name)
  }

  async function fire(timer) {
    timers = timers.filter((other) => other !== timer)
    now = Math.max(now, timer.at)
    timer.run()
    await flush()
  }

  /** The message never arrives. */
  function lose(timer) { timers = timers.filter((other) => other !== timer) }

  async function run(ms) {
    const end = now + ms
    await flush()
    for (;;) {
      const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.order - b.order)[0]
      if (next === undefined) break
      await fire(next)
    }
    now = end
  }

  /** After the network heals, every open page must show the authority's log and nothing else. */
  function assertConverged() {
    if (faults.length) throw faults[0]
    const log = authority.pull()
    const placed = log.map((event) => rootOf(event.id))
    assert.equal(new Set(placed).size, placed.length, "one move holds two turns")
    for (const { name, replica } of tabs.values()) {
      const view = replica.view()
      assert.equal(view.broken, null, name)
      assert.equal(view.undecided, 0, `${name} still waits: ${JSON.stringify({
        moves: view.moves.slice(-3), link: view.link, turns: log.length, tail: log.at(-1),
        disk: JSON.parse(disks.get(tabs.get(name).device)?.text ?? "null")?.open, timers: timers.map((timer) => [timer.at - now, timer.label])
      })}`)
      assert.deepEqual(view.moves.map(({ status, ...move }) => move), log, name)
      assert.equal(view.link, "online")
    }
  }

  /** No move disappears. It is in the log, or the player was told why it is not. Never both. */
  function assertAccounted(name) {
    const { replica, played } = tabs.get(name)
    const view = replica.view()
    for (const move of played) {
      const fates = [view.moves, view.outcomes.map((outcome) => outcome.move)].flat().filter((other) => rootOf(other.id) === rootOf(move.id))
      assert.equal(fates.length, 1, `${name} played ${move.data} and has ${fates.length} records of it`)
    }
  }

  /** The same promise for the whole device: it holds in every open tab, whichever tab played and whichever died. */
  function assertRemembered() {
    for (const [id, { device, data }] of history) {
      for (const tab of tabs.values()) {
        if (tab.device !== device) continue
        const view = tab.replica.view()
        const fates = [...view.moves, ...view.outcomes.map((outcome) => outcome.move)].filter((other) => rootOf(other.id) === rootOf(id))
        assert.equal(fates.length, 1, `${device} played ${data} and ${tab.name} has ${fates.length} records of it`)
      }
    }
  }

  return {
    open, play, crash, run, fire, lose, schedule, authority, disks, tabs,
    timers: () => [...timers], assertConverged, assertAccounted, assertRemembered,
    setRoute: (next) => { route = next },
    setStorageFails: (next) => { storageFails = next }
  }
}
