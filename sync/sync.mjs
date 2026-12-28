// Arcade Sync: show a move at once, keep it through a disconnect, and say what happened to it.
//
// One ordered log is the truth. A move names the turn it wants, so the log decides every race:
// the same move at that turn is confirmed, another move at that turn is a conflict. A failed
// request decides nothing. The same bytes are sent again until the log answers.
//
// No dependencies, no clock, no randomness beyond what the caller can inject. See docs/sync.md.

/** Whether `event` is `move`. The default compares IDs, which the replica never reuses. */
const sameId = (event, move) => event.id === move.id

const SAVED_VERSION = 1

/**
 * A rebased move is the first move's ID with its new turn: `id#7`. Every tab that holds the move
 * then gives it the same ID, and the log shows when one of them has already placed it.
 */
const rootOf = (id) => typeof id === "string" ? id.replace(/#\d+$/, "") : id

/** 128 random bits. Browsers offer `crypto.randomUUID` only on https and localhost, not on a phone that opens a local address. */
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")

/** The part of a move that leaves the device. */
const wire = ({ id, turn, seat, data, proof }) => ({ id, turn, seat, data, ...(proof === undefined ? {} : { proof }) })

/** Rules that throw have refused. Otherwise one bad event would look like a bad connection. */
const guarded = (rules) => (state, seat, data) => {
  try { return rules.step(state, seat, data) } catch (cause) { return { ok: false, reason: String(cause?.message ?? cause) } }
}

const placed = (move) => typeof move === "object" && move !== null && Number.isSafeInteger(move.turn) && move.turn >= 0 &&
  Number.isSafeInteger(move.seat)

/**
 * What the log says about a move: "open" while its turn is empty, "confirmed" when the move
 * holds its turn, or "conflict" when another event holds it.
 */
export function fateOf(move, log, same = sameId) {
  const holder = log[move.turn]
  if (holder === undefined) return { kind: "open" }
  return same(holder, move) ? { kind: "confirmed" } : { kind: "conflict", winner: holder }
}

/**
 * The authority's half: one append-only log per match.
 *
 * `push` answers "appended", "duplicate" (this move already holds its turn), "conflict" (another
 * move holds it), "ahead" (an earlier turn is still empty) or "refused" (the rules say no).
 * Only "refused" ends a move by itself. It is final because the log before a turn never changes.
 */
export function createAuthority({ rules, log = [], same = sameId }) {
  const events = []
  const step = guarded(rules)
  let state = rules.initial
  const place = (move) => {
    if (!placed(move)) return { status: "refused", reason: "The move has no turn or no seat." }
    const fate = fateOf(move, events, same)
    if (fate.kind !== "open") return { status: fate.kind === "confirmed" ? "duplicate" : "conflict" }
    if (move.turn !== events.length) return { status: "ahead" }
    const next = step(state, move.seat, move.data)
    if (!next.ok) return { status: "refused", reason: next.reason }
    state = next.state
    events.push(wire(move))
    return { status: "appended" }
  }
  for (const event of log) {
    const { status } = place(event)
    if (status !== "appended") throw new Error(`Saved turn ${event.turn} does not replay (${status}).`)
  }
  return { push: place, pull: () => [...events], state: () => state }
}

/**
 * Runs one asynchronous job at a time. `kick` runs it now, or once more if it is already running.
 * `wait(failures)` returns the delay before the next automatic run, or null for none.
 */
function loop(job, wait, schedule) {
  let running = null
  let again = false
  let stopped = false
  let failures = 0
  let cancel
  function kick() {
    if (stopped) return Promise.resolve()
    if (running) { again = true; return running }
    cancel?.()
    running = (async () => {
      do {
        again = false
        try { await job(); failures = 0 } catch { failures += 1 }
      } while (again && !stopped)
      running = null
      const delay = stopped ? null : wait(failures)
      if (delay !== null) cancel = schedule(kick, delay)
    })()
    return running
  }
  return { kick, stop: () => { stopped = true; cancel?.() } }
}

/**
 * One player's copy of a match.
 *
 * `rules.step(state, seat, data)` returns `{ ok: true, state }` or `{ ok: false, reason }`.
 * `transport.pull()` resolves to the whole log. `transport.push(move)` resolves to an authority
 * answer. Either may reject or hang: that means "unknown", never "no".
 * `storage` is `{ read(), write(text) }`, synchronous like localStorage, one key per match and seat.
 */
export function createReplica({
  rules, seat, transport, storage, sign, rebase, same = sameId,
  poll = 1000, timeout = 10_000, maxDelay = 30_000,
  newId = randomId, random = Math.random,
  schedule = (run, ms) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer) }
}) {
  if (sign && rebase) throw new Error("A signed move is bound to its turn and cannot be rebased.")

  let log = []
  let confirmed = rules.initial
  /** Moves the log has not decided, oldest first. The first wants turn `log.length`, the rest follow it. */
  let open = []
  /** Moves that were sent but could not be saved, and whose turn another tab then took. Only the log can decide them. */
  let loose = []
  /** Moves that did not make it, oldest first, until the player dismisses them. */
  let outcomes = []
  let link = "connecting"
  let broken = null
  let durable = storage !== undefined
  /** False when the last look at storage failed. Writing over what this page cannot read could erase another tab's move. */
  let readable = true
  let closed = false
  let current
  /** What storage held when this page last agreed with it. */
  let agreed = null
  const step = guarded(rules)
  const unanswered = new Set()
  /** IDs of moves this replica has finished with, so that a saved copy cannot bring one back. */
  const finished = new Set()
  const listeners = new Set()

  // ------------------------------------------------------------- view

  const shownState = () => open.length ? open[open.length - 1].state : confirmed

  function publish() {
    current = Object.freeze({
      state: shownState(),
      confirmed,
      moves: [
        ...log.map((event) => ({ ...event, status: "confirmed" })),
        ...open.map((move) => ({ ...wire(move), status: move.status }))
      ],
      undecided: open.length,
      outcomes: [...outcomes],
      link, broken, durable: durable && !loose.length
    })
    for (const listener of [...listeners]) {
      // A listener that throws is a fault in the page, not in the match.
      try { listener(current) } catch (cause) { queueMicrotask(() => { throw cause }) }
    }
  }

  // ------------------------------------------------------------- deciding moves

  function lose(kind, move, detail) {
    finished.add(move.id)
    if (outcomes.some((known) => known.move.id === move.id)) return
    outcomes.push({ kind, move: wire(move), ...detail })
  }

  /** End the open move at `index`. Later moves were made on a board that never came to be: return them unplayed. */
  function endAt(index, kind, detail) {
    const [move, ...later] = open.splice(index)
    lose(kind, move, detail)
    for (const next of later) lose("dropped", next, { reason: "An earlier move was not accepted." })
  }

  /** Recompute the state after each open move. */
  function restack() {
    let state = confirmed
    for (const [index, move] of open.entries()) {
      const next = step(state, move.seat, move.data)
      if (!next.ok) {
        return move.winner
          ? endAt(index, "conflict", { winner: move.winner, reason: next.reason })
          : endAt(index, "refused", { reason: next.reason })
      }
      state = move.state = next.state
    }
  }

  /** Another tab holding this move may have found it a later turn. */
  const landed = (move) => rebase && log.slice(move.turn).some((event) => event.seat === move.seat && rootOf(event.id) === rootOf(move.id))

  function settle() {
    while (open.length) {
      const move = open[0]
      const fate = fateOf(move, log, same)
      if (fate.kind === "open") break
      if (fate.kind === "confirmed") { finished.add(move.id); open.shift(); continue }
      const winner = wire(fate.winner)
      if (landed(move)) {
        finished.add(move.id)
        open.shift()
        continue
      }
      if (!rebase?.(move.data, { move: wire(move), winner, state: confirmed })) {
        endAt(0, "conflict", { winner })
        break
      }
      // A new turn makes it a new move, so it needs a new ID. The old one can only lose its old turn.
      open = open.map((old, index) => {
        const turn = log.length + index
        return { ...old, id: `${rootOf(old.id)}#${turn}`, turn, status: "sending", winner }
      })
    }
    loose = loose.filter((move) => {
      const fate = fateOf(move, log, same)
      if (fate.kind === "open" && (open.length || move.turn !== log.length)) return true
      if (fate.kind === "open") open.push(move)
      else if (fate.kind === "conflict" && !landed(move)) lose("conflict", move, { winner: wire(fate.winner) })
      else finished.add(move.id)
      return false
    })
    restack()
  }

  /** Extend the checked log. Returns whether it grew. A shorter log is an old answer that arrived late. */
  function check(events) {
    if (!Array.isArray(events)) throw new Error("The log is not a list.")
    const known = Math.min(log.length, events.length)
    for (let turn = 0; turn < known; turn++) {
      if (!placed(events[turn]) || !same(events[turn], log[turn])) return halt(`Turn ${turn} changed after it was confirmed.`)
    }
    let state = confirmed
    for (let turn = known; turn < events.length; turn++) {
      const event = events[turn]
      if (!placed(event) || event.turn !== turn) return halt(`Turn ${turn} is missing from the log.`)
      const next = step(state, event.seat, event.data)
      if (!next.ok) return halt(`Turn ${turn} does not follow the rules (${next.reason}).`)
      state = next.state
    }
    if (events.length <= log.length) return false
    confirmed = state
    log = [...log, ...events.slice(known).map(wire)]
    return true
  }

  function receive(events) {
    if (closed || broken) return
    const changed = adopt()
    if (broken) return
    const grew = check(events)
    if (broken) return
    if (grew) { settle(); write() }
    if (grew || changed) publish()
  }

  /** The log contradicts itself or the rules. Keep the last state this device checked, and stop. */
  function halt(reason) {
    broken = reason
    pushes.stop()
    pulls.stop()
    publish()
    return false
  }

  // ------------------------------------------------------------- saved moves

  function readSaved() {
    if (!storage) return null
    let text
    try { text = storage.read(); readable = true } catch { readable = durable = false; return null }
    if (durable && text !== null && text === agreed) return null
    try {
      const saved = JSON.parse(text ?? "null")
      // Another tab runs a later version of this file.
      if (saved?.version > SAVED_VERSION) readable = durable = false
      const listed = saved?.version === SAVED_VERSION && [saved.log, saved.open, saved.outcomes].every(Array.isArray)
      const placed = listed && saved.open.every((move, index) =>
        typeof move?.id === "string" && move.seat === seat && move.turn === saved.log.length + index)
      if (!placed) return null
      return { ...saved, text, outcomes: saved.outcomes.filter((outcome) => typeof outcome?.kind === "string" && typeof outcome.move?.id === "string") }
    } catch { return null }
  }

  /**
   * Take in what this device saved: before a reload, or in another tab that may be gone by now.
   * Storage is synchronous, so what is saved is what this device knows. Every entry point adopts it
   * first and saves last, and tabs cannot drift apart. Returns whether anything changed.
   */
  function adopt() {
    if (closed || broken) return false
    const before = stamp()
    const saved = readSaved()
    if (!saved) {
      // Nothing to take in. If an earlier save failed, this one may work.
      if (!durable && readable) write()
      return stamp() !== before
    }
    const mine = new Map(open.map((move) => [move.id, move]))
    const known = new Set(saved.outcomes.map(({ move }) => move.id))
    // A page whose last save failed knows more than the disk. Otherwise, what the disk lacks was decided or read in another tab.
    outcomes = [...saved.outcomes, ...(durable ? [] : outcomes.filter(({ move }) => !known.has(move.id)))]
    for (const id of known) finished.add(id)
    if (saved.log.length > log.length && !check(saved.log)) return false

    // Compare first IDs: a tab that could not save may have given the same move another turn.
    const told = new Set(outcomes.map(({ move }) => rootOf(move.id)))
    const inLog = (move) => landed(move) || fateOf(move, log, same).kind === "confirmed"
    const line = []
    let parted = false
    for (const move of saved.open) {
      if (inLog(move)) finished.add(move.id)
      else if (finished.has(move.id) || told.has(rootOf(move.id))) parted = true
      else if (parted) lose("dropped", move, { reason: "An earlier move was not accepted." })
      else line.push(mine.get(move.id) ?? { ...wire(move), status: "undelivered" })
    }
    parted = false
    for (const [index, move] of open.entries()) {
      const root = rootOf(move.id)
      if (finished.has(move.id) || told.has(root) || line.some((other) => rootOf(other.id) === root)) continue
      if (inLog(move) || (durable && move.status !== "signing")) { finished.add(move.id); continue }
      const turn = line.length ? line[0].turn + line.length : Math.min(move.turn, log.length)
      if (move.turn === turn && !parted) { line.push(move); continue }
      parted = true
      // The first move may have reached the authority already. The rest never left.
      if (index === 0 && move.status !== "signing") loose.push(move)
      else lose("dropped", move, { reason: move.turn < turn ? "Another tab already played this turn." : "An earlier move was not accepted." })
    }
    open = line
    settle()
    agreed = saved.text
    if (record() !== agreed) write()
    else durable = true
    const changed = stamp() !== before
    if (changed && deliverable()) void pushes.kick()
    return changed
  }

  /** What this page and another tab can disagree about. */
  const stamp = () => JSON.stringify([durable, log.length, open.map((move) => move.id), loose.length, outcomes.map(({ move }) => move.id)])

  /** What the device keeps. A move waiting for its signature has not left the page, so it is not in it. */
  const record = () => JSON.stringify({ version: SAVED_VERSION, log, open: open.filter((move) => move.status !== "signing").map(wire), outcomes })

  /** Runs before the first request for a move, so a reload cannot forget one that left the device. */
  function write() {
    if (!storage || closed || broken) return
    if (!readable) { durable = false; return }
    try {
      const text = record()
      storage.write(text)
      agreed = text
      durable = true
    } catch { durable = false }
  }

  // ------------------------------------------------------------- network

  /** A request that never answers is a request that failed. */
  const answer = (request) => new Promise((resolve, reject) => {
    const cancel = schedule(() => finish(reject, new Error("No answer in time.")), timeout)
    const finish = (settleWith, value) => { cancel(); unanswered.delete(cancel); settleWith(value) }
    unanswered.add(cancel)
    Promise.resolve().then(request).then((value) => finish(resolve, value), (cause) => finish(reject, cause))
  })

  // Up to a quarter early, so that players who lost the same connection do not return together.
  const spread = (delay) => delay * (1 - random() / 4)
  const backoff = (failures) => spread(Math.min(maxDelay, poll * 2 ** Math.min(failures - 1, 10)))
  const deliverable = () => open.length > 0 && open[0].status !== "signing"

  const pushes = loop(async () => {
    while (deliverable() && !closed && !broken) {
      const move = open[0]
      let reply
      try { reply = await answer(() => transport.push(wire(move))) } catch (cause) {
        if (open.includes(move) && move.status !== "undelivered" && !closed) { move.status = "undelivered"; publish() }
        throw cause
      }
      if (closed || broken) continue
      if (adopt()) publish()
      if (!open.includes(move)) continue
      if (reply?.status === "appended" || reply?.status === "duplicate") receive([...log, wire(move)])
      else if (reply?.status === "refused") {
        endAt(open.indexOf(move), "refused", { reason: reply.reason ?? "The authority refused this move." })
        settle()
        write()
        publish()
      } else {
        // The turn is taken, or an earlier one is empty. The log says which move holds it.
        void pulls.kick()
        throw new Error("The authority did not take this move.")
      }
    }
  }, (failures) => failures && deliverable() ? backoff(failures) : null, schedule)

  const pulls = loop(async () => {
    let next = "offline"
    // Another tab may have died with a move on its way.
    if (adopt()) publish()
    try {
      const events = await answer(() => transport.pull())
      receive(events)
      // Shorter than what is confirmed: a copy that lags, or an authority that lost its log.
      next = events.length < log.length ? "behind" : "online"
    } finally {
      if (!closed && !broken && link !== next) {
        link = next
        publish()
        // The connection is back: do not sit out the rest of a long delay.
        if (next === "online") void pushes.kick()
      }
    }
  }, (failures) => failures ? backoff(failures) : spread(poll), schedule)

  /** Send what is waiting and read the log now. Call it when the browser comes back online. */
  const sync = () => Promise.all([pushes.kick(), pulls.kick()]).then(() => undefined)

  // ------------------------------------------------------------- playing

  const no = (reason, message) => ({ ok: false, reason, message })

  /**
   * Play `data` on the board now shown. The view changes before this returns.
   * `{ ok: false }` means nothing was played. Every played move ends in the log or in `outcomes`.
   */
  function play(data) {
    if (closed) return no("closed", "This match was closed.")
    if (broken) return no("broken", broken)
    if (open.some((move) => move.status === "signing")) return no("signing", "Sign or decline the last move first.")
    const before = log.length + open.length
    if (adopt()) publish()
    if (broken) return no("broken", broken)
    if (log.length + open.length !== before) {
      void sync()
      return no("other-tab", "Another tab already moved. Look at the board again.")
    }
    const state = shownState()
    const next = step(state, seat, data)
    if (!next.ok) return no("illegal", next.reason)
    const move = { id: newId(), turn: before, seat, data: structuredClone(data), state: next.state, status: sign ? "signing" : "sending" }
    open.push(move)
    write()
    publish()
    if (sign) void seal(move, state)
    else void pushes.kick()
    return { ok: true, id: move.id }
  }

  async function seal(move, state) {
    let proof
    let reason = "The move was not signed."
    try { proof = await sign(wire(move), state) } catch (cause) { if (cause instanceof Error) reason = cause.message }
    // If the turn was decided while the wallet was open, this signature must not leave the device.
    if (closed || !open.includes(move)) return
    if (adopt()) publish()
    if (broken || !open.includes(move)) return
    if (proof === undefined) endAt(open.indexOf(move), "declined", { reason })
    else { move.proof = proof; move.status = "sending" }
    write()
    publish()
    void pushes.kick()
  }

  publish()
  return {
    view: () => current,
    /** Calls `listener` after every change. Returns a function that stops it. */
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    play, sync, receive,
    /**
     * Take back the move that waits for its signature, for a wallet that never answers. It ends as
     * `declined`, and a signature that arrives later is not used. Returns whether there was one.
     */
    cancel() {
      if (adopt()) publish()
      const index = open.findIndex((move) => move.status === "signing")
      if (closed || broken || index < 0) return false
      endAt(index, "declined", { reason: "The move was cancelled before it was signed." })
      write()
      publish()
      return true
    },
    /** The player has read the outcomes. */
    dismiss() {
      // Another tab may have saved an outcome that is not on this screen yet. That one stays.
      const read = new Set(outcomes.map(({ move }) => move.id))
      adopt()
      outcomes = outcomes.filter(({ move }) => !read.has(move.id))
      write()
      publish()
    },
    /** Load saved moves and connect. */
    start() {
      adopt()
      publish()
      return sync()
    },
    /** Stop all work. Saved moves stay saved. */
    close() {
      closed = true
      pushes.stop()
      pulls.stop()
      for (const cancel of unanswered) cancel()
      listeners.clear()
    }
  }
}
