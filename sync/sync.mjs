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
  newId = () => crypto.randomUUID(), random = Math.random,
  schedule = (run, ms) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer) }
}) {
  if (sign && rebase) throw new Error("A signed move is bound to its turn and cannot be rebased.")

  let log = []
  let confirmed = rules.initial
  /** Moves the log has not decided, oldest first. The first wants turn `log.length`, the rest follow it. */
  let open = []
  /** Moves that did not make it, oldest first, until the player dismisses them. */
  let outcomes = []
  let link = "connecting"
  let broken = null
  let durable = storage !== undefined
  let closed = false
  let current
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
      link, broken, durable
    })
    for (const listener of [...listeners]) {
      // A listener that throws is a fault in the page, not in the match.
      try { listener(current) } catch (cause) { queueMicrotask(() => { throw cause }) }
    }
  }

  // ------------------------------------------------------------- deciding moves

  function lose(kind, move, detail) {
    finished.add(move.id)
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

  function settle() {
    while (open.length) {
      const move = open[0]
      const fate = fateOf(move, log, same)
      if (fate.kind === "open") break
      if (fate.kind === "confirmed") { finished.add(move.id); open.shift(); continue }
      const winner = wire(fate.winner)
      if (!rebase?.(move.data, { move: wire(move), winner, state: confirmed })) {
        endAt(0, "conflict", { winner })
        break
      }
      // A new turn makes it a new move, so it needs a new ID. The old one can only lose its old turn.
      open = open.map((old, index) => {
        finished.add(old.id)
        return { ...old, id: newId(), turn: log.length + index, status: "sending", winner }
      })
    }
    restack()
  }

  /** Extend the checked log. Returns whether it grew. A shorter log is an old answer that arrived late. */
  function extend(events) {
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
    settle()
    return true
  }

  function receive(events) {
    if (closed || broken || !extend(events)) return
    save()
    publish()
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
    try {
      const saved = JSON.parse(storage.read() ?? "null")
      const listed = saved?.version === SAVED_VERSION && [saved.log, saved.open, saved.outcomes].every(Array.isArray)
      const placed = listed && saved.open.every((move, index) =>
        typeof move?.id === "string" && move.seat === seat && move.turn === saved.log.length + index)
      return placed ? saved : null
    } catch { return null }
  }

  /**
   * Take in what this device saved: before a reload, or in another tab that may be gone by now.
   * Sending its move twice is harmless. Never sending it is not. Returns whether anything changed.
   */
  function adopt() {
    const saved = readSaved()
    if (!saved) return false
    let changed = saved.log.length > log.length && extend(saved.log)
    if (broken) return false
    for (const move of saved.open) {
      if (finished.has(move.id) || open.some((own) => own.id === move.id)) continue
      const fate = fateOf(move, log, same)
      if (fate.kind === "conflict") { lose("conflict", move, { winner: wire(fate.winner) }); changed = true }
      if (fate.kind === "open" && move.turn === log.length + open.length) {
        open.push({ ...wire(move), status: "undelivered" })
        changed = true
        void pushes.kick()
      }
    }
    restack()
    return changed
  }

  /**
   * A move is saved before its first request, so a reload cannot forget one that left the device.
   * A move waiting for its signature has not left, so it is not saved.
   */
  function save() {
    if (!storage) return
    adopt()
    const sealed = open.filter((move) => move.status !== "signing").map(wire)
    // Another tab may have sent a move while this one waits for a signature. Never erase its record.
    const rivals = sealed.length ? [] : (readSaved()?.open ?? [])
      .filter((move) => !finished.has(move.id) && move.turn === log.length)
    try {
      storage.write(JSON.stringify({ version: SAVED_VERSION, log, open: sealed.length ? sealed : rivals, outcomes }))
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
      if (closed || broken || !open.includes(move)) continue
      if (reply?.status === "appended" || reply?.status === "duplicate") receive([...log, wire(move)])
      else if (reply?.status === "refused") {
        endAt(0, "refused", { reason: reply.reason ?? "The authority refused this move." })
        save()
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
    save()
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
    const rival = readSaved()?.open.find((saved) => saved.turn === move.turn && !finished.has(saved.id))
    if (rival) endAt(open.indexOf(move), "dropped", { reason: "Another tab already played this turn." })
    else if (proof === undefined) endAt(open.indexOf(move), "declined", { reason })
    else { move.proof = proof; move.status = "sending" }
    save()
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
    /** The player has read the outcomes. */
    dismiss() { outcomes = []; save(); publish() },
    /** Load saved moves and connect. */
    start() {
      const saved = readSaved()
      if (saved) { outcomes = [...saved.outcomes]; for (const { move } of outcomes) finished.add(move?.id) }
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
