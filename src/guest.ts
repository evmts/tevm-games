/**
 * Free tables, from the player's side. This device makes a key per table, keeps it in browser
 * storage, signs its own moves and replays everything the host returns before showing it.
 *
 * A signed move is saved before it is sent. A dropped connection, a reload or a lost answer
 * therefore ends in the same place: the saved move is sent again, and the host treats the
 * second copy as the first.
 */
import type { Effect } from "effect"
import type { Rules } from "../channel/Rules.vibe"
import {
  guestAddress, replayGuest, signGuestMove, signRematch, type GuestMove, type GuestReading
} from "../network/guest.vibe"
import type { WireEvent } from "../network/wire.vibe"
import type { GameKind, GuestGrant, GuestsPort, Hex, MatchStream, Seat } from "./port.ts"
import type { MatchRecord } from "./record.ts"

type Run = <A, E>(effect: Effect.Effect<A, E, any>) => Promise<A>

export interface GuestHost {
  /** Rejects only when no HTTP answer arrived. */
  request(method: string, path: string, body: unknown, signal: AbortSignal): Promise<{ status: number; body: string }>
  readonly storage: { get(key: string): string | null; set(key: string, value: string | null): void }
  readonly run: Run
  readonly games: Readonly<Record<GameKind, { readonly rules: Rules; readonly hash: Hex }>>
  /** Calls `listener` when the network or the page returns. */
  onWake(listener: () => void): () => void
  random(bytes: number): Uint8Array
}

interface Saved {
  readonly id: Hex
  readonly game: GameKind
  readonly seat: Seat
  readonly key: Hex
  /** A signed move the host has not confirmed yet. */
  readonly outbox: WireEvent | null
  /** The last reading this device replayed. It shows the match while offline. */
  readonly reading: GuestReading | null
}

const INDEX = "arcade.guest.v1"
/** Finished matches kept on this device. */
const KEEP = 24
/** Unfinished tables kept. The host closes a table after a week, so an older one is dead. */
const KEEP_OPEN = 200
const READ_TIMEOUT_MS = 30_000
const SEND_TIMEOUT_MS = 10_000
const CROWDED_MS = 3000
const RETRY_MS = [500, 1000, 2000, 4000, 8000, 15_000]

export const GUEST_PREFIX = "guest:"
export const guestMatchId = (id: Hex) => GUEST_PREFIX + id
const tableOf = (matchId: string) => matchId.slice(GUEST_PREFIX.length) as Hex

/** A refusal by the host. Retrying the same request cannot help. */
export class GuestRefusal extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

const toHex = (bytes: Uint8Array) => ("0x" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")) as Hex
const toBytes = (hex: Hex) => Uint8Array.from(hex.slice(2).match(/../g) ?? [], pair => Number.parseInt(pair, 16))
const movesOf = (events: ReadonlyArray<WireEvent>): ReadonlyArray<GuestMove> =>
  events.map(event => ({ seat: event.seat, data: event.data, signature: event.signature }))

export function guestTables(host: GuestHost): GuestsPort {
  const slot = (id: string) => `${INDEX}.${id}`
  // Storage may be blocked. The open table then lives as long as the page.
  const memory = new Map<string, Saved>()
  // Rows a full storage refused. The copy in memory is newer than the stored one.
  const unsaved = new Set<string>()
  const kindOf = (hash: string) =>
    (Object.keys(host.games) as GameKind[]).find(kind => host.games[kind].hash === hash) ?? null

  function index(): string[] {
    try {
      const ids: unknown = JSON.parse(host.storage.get(INDEX) ?? "[]")
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
    } catch { return [] }
  }
  function load(id: string): Saved | null {
    if (unsaved.has(id)) return memory.get(id) ?? null
    try {
      const value = JSON.parse(host.storage.get(slot(id)) ?? "null") as Saved | null
      if (value && value.id === id && value.game in host.games && (value.seat === 0 || value.seat === 1) &&
        /^0x[0-9a-f]{64}$/.test(value.key)) return value
    } catch { /* A damaged row is the same as no seat. */ }
    return memory.get(id) ?? null
  }
  function save(row: Saved) {
    memory.set(row.id, row)
    const text = JSON.stringify(row)
    host.storage.set(slot(row.id), text)
    if (host.storage.get(slot(row.id)) === text) unsaved.delete(row.id)
    else unsaved.add(row.id)
    const ids = [row.id as string, ...index().filter(id => id !== row.id)]
    // A seat at an unfinished table exists nowhere else, so only a finished match makes room.
    const kept = ids.filter((id, at) => at < KEEP || (at < KEEP_OPEN && !finished(load(id))))
    for (const old of ids) if (!kept.includes(old)) drop(old)
    host.storage.set(INDEX, JSON.stringify(kept))
  }
  const finished = (row: Saved | null) => row === null || (row.reading?.events.at(-1)?.result ?? 0) !== 0
  function drop(id: string) {
    memory.delete(id)
    unsaved.delete(id)
    host.storage.set(slot(id), null)
  }
  function forget(id: string) {
    drop(id)
    host.storage.set(INDEX, JSON.stringify(index().filter(other => other !== id)))
  }
  const patch = (id: string, change: Partial<Saved>) => {
    const row = load(id)
    if (row) save({ ...row, ...change })
  }

  async function call(method: string, path: string, body?: unknown, signal = AbortSignal.timeout(SEND_TIMEOUT_MS)) {
    const reply = await host.request(method, path, body, signal)
    let value: any
    try { value = JSON.parse(reply.body) } catch { value = null }
    if (reply.status >= 200 && reply.status < 300 && value) return value
    // A busy or failing host may recover. Every other refusal is final.
    const text = typeof value?.message === "string" ? value.message : `The table host answered ${reply.status}.`
    if (reply.status >= 500 || reply.status === 429 || !value?.code) throw new Error(text)
    throw new GuestRefusal(String(value.code), text)
  }

  /** Sleep, unless the network or the page returns first. */
  const pause = (ms: number, closed: AbortSignal) => new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); unwatch(); closed.removeEventListener("abort", done); resolve() }
    const timer = setTimeout(done, ms)
    const unwatch = host.onWake(done)
    closed.addEventListener("abort", done)
    if (closed.aborted) done()
  })

  /** Check a reading against the rules, the signatures and what this device already saw. */
  async function verify(reading: GuestReading, saved: Saved | null) {
    const { table } = reading
    const game = kindOf(table.rulesHash)
    if (game === null) throw new GuestRefusal("unknown-rules", "This table plays a game this version of the arcade does not have. Reload to update.")
    if (saved) {
      if (table.seats[saved.seat] !== await host.run(guestAddress(toBytes(saved.key)))) {
        throw new GuestRefusal("seat", "The host gave your seat to another key. Open a new table.")
      }
      const before = saved.reading
      if (before && before.table.seats.some((player, seat) => player !== null && player !== table.seats[seat])) {
        throw new GuestRefusal("seat", "The host changed a player after the table opened. Open a new table.")
      }
      if (before && (before.events.length > reading.events.length ||
        before.events.some((event, at) => event.signature !== reading.events[at]?.signature))) {
        throw new GuestRefusal("history", "The host changed or lost moves this device already confirmed.")
      }
    }
    const [seat0, seat1] = table.seats
    if (seat0 === null || seat1 === null) return { game, match: null }
    const match = await host.run(replayGuest({ id: table.id, rulesHash: table.rulesHash, seats: [seat0, seat1] },
      movesOf(reading.events), host.games[game].rules))
    return { game, match }
  }

  function streamOf(reading: GuestReading, saved: Saved | null, opening: MatchStream["opening"]): MatchStream {
    const { table, events } = reading
    const waiting = saved?.outbox && saved.outbox.turn === events.length + 1 ? saved.outbox : null
    return {
      matchId: guestMatchId(table.id),
      opponentSeated: table.seats[0] !== null && table.seats[1] !== null,
      events: events.map((event, seq) => ({
        seq, seat: event.seat, moveData: event.data, signer: table.seats[event.seat] ?? "0x", signature: event.signature
      })),
      ...(opening ? { opening } : {}),
      next: table.next,
      outbox: waiting ? { seq: waiting.turn - 1, seat: waiting.seat, moveData: waiting.data } : null
    }
  }

  // One sender per table. It owns the retries, so a move is never sent by two loops at once.
  const sending = new Map<string, Promise<void>>()
  // A dead connection shows first in the send. An open read may not notice for 20 seconds.
  const readers = new Map<string, Set<(cause: unknown) => void>>()
  function send(id: Hex): Promise<void> {
    const running = sending.get(id)
    if (running) return running
    // A reading can confirm this move while its own answer is late, and the player can then sign the next one.
    const replaced = (event: WireEvent) => {
      const now = load(id)?.outbox
      return now != null && now.signature !== event.signature
    }
    const work = (async () => {
      for (let attempt = 0; ; attempt++) {
        const event = load(id)?.outbox
        if (!event) return
        try {
          await call("POST", `/tables/${id}/events`, event)
          if (replaced(event)) { attempt = -1; continue }
          return
        } catch (cause) {
          if (replaced(event)) { attempt = -1; continue }
          if (cause instanceof GuestRefusal) {
            patch(id, { outbox: null })
            throw cause
          }
          for (const report of readers.get(id) ?? []) report(cause)
          await pause(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!, new AbortController().signal)
        }
      }
    })().finally(() => { sending.delete(id) })
    sending.set(id, work)
    return work
  }

  async function ingest(reading: GuestReading) {
    const saved = load(reading.table.id)
    const { game, match } = await verify(reading, saved)
    if (saved) {
      const settled = saved.outbox && reading.events.length >= saved.outbox.turn
      const latest = load(saved.id) ?? saved
      save({ ...latest, reading, outbox: settled ? null : latest.outbox })
    }
    return { game, match, saved: load(reading.table.id) }
  }

  const grantOf = (id: Hex, game: GameKind, seat: Seat | null, open: boolean): GuestGrant => ({ id, game, seat, open })

  async function openTable(game: GameKind, seat: Seat, key: Hex, opponent?: string): Promise<GuestGrant> {
    const id = toHex(host.random(16))
    const player = await host.run(guestAddress(toBytes(key)))
    // Saved first, so a lost answer still leaves this device able to claim the seat it asked for.
    save({ id, game, seat, key, outbox: null, reading: null })
    try {
      const reading = await call("PUT", `/tables/${id}`,
        { rulesHash: host.games[game].hash, seat, player, ...(opponent ? { opponent } : {}) }) as GuestReading
      await ingest(reading)
    } catch (cause) {
      forget(id)
      throw cause
    }
    return grantOf(id, game, seat, false)
  }

  return {
    open: (game, seat) => openTable(game, seat, toHex(host.random(32))),

    async visit(id) {
      const saved = load(id)
      // A held seat opens from this device, with or without a connection.
      if (saved?.reading) return grantOf(id, saved.game, saved.seat, false)
      const reading = await call("GET", `/tables/${id}`) as GuestReading
      // A request for this seat may never have arrived. Then the seat is free, or somebody else has it.
      if (saved && reading.table.seats[saved.seat] !== await host.run(guestAddress(toBytes(saved.key)))) forget(id)
      // A rematch names the keys of the match before it. Its link may be opened before its button is pressed.
      if (!load(id)) {
        for (const row of index().map(load)) {
          const mine = row?.reading?.table.seats[row.seat]
          if (!row || !mine || !reading.table.seats.includes(mine)) continue
          save({ id, game: row.game, seat: reading.table.seats[0] === mine ? 0 : 1, key: row.key, outbox: null, reading: null })
          break
        }
      }
      const seat = load(id)?.seat ?? null
      const { game } = await ingest(reading)
      return grantOf(id, game, seat, reading.table.seats.includes(null) && seat === null)
    },

    async join(id) {
      const before = await call("GET", `/tables/${id}`) as GuestReading
      const { game } = await verify(before, null)
      const fresh = toHex(host.random(32))
      await host.run(guestAddress(toBytes(fresh)))
      // Another tab may have asked for this seat in the meantime. Both must use one key, so look
      // and save without waiting in between.
      const held = load(id)
      const key = held?.key ?? fresh
      if (!held) save({ id, game, seat: before.table.seats[0] === null ? 0 : 1, key, outbox: null, reading: null })
      const player = await host.run(guestAddress(toBytes(key)))
      const seat: Seat = before.table.seats[0] === null || before.table.seats[0] === player ? 0 : 1
      if (load(id)?.seat !== seat) patch(id, { seat })
      try {
        const reading = await call("POST", `/tables/${id}/join`, { player }) as GuestReading
        if (!load(id)) save({ id, game, seat, key, outbox: null, reading: null })
        await ingest(reading)
      } catch (cause) {
        // The seat went to somebody else. Keep nothing that claims otherwise.
        if (cause instanceof GuestRefusal && !load(id)?.reading) forget(id)
        throw cause
      }
      return grantOf(id, game, seat, false)
    },

    watch(matchId, onStream, onError) {
      const id = tableOf(matchId)
      const closed = new AbortController()
      let read: AbortController | undefined
      // A socket that died while the page slept never reports it. Start over when the page returns.
      const unwatch = host.onWake(() => read?.abort())
      let troubled = false
      const report = (cause: unknown) => { troubled = true; onError(cause); read?.abort() }
      const reports = readers.get(id) ?? new Set()
      readers.set(id, reports.add(report))
      const loop = async () => {
        const saved = load(id)
        let rev = -1
        if (saved?.reading) {
          try {
            const { match } = await verify(saved.reading, null)
            if (!closed.signal.aborted) onStream(streamOf(saved.reading, saved, match?.opening))
          } catch { /* A damaged copy does not block the live table. */ }
        }
        if (saved?.outbox) void send(id).catch(onError)
        for (let failures = 0; !closed.signal.aborted;) {
          read = new AbortController()
          const asked = Date.now()
          try {
            const signal = AbortSignal.any([closed.signal, read.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
            // Ask for the table at once after an outage. Waiting for news would keep a stale warning on screen.
            const reading = await call("GET", `/tables/${id}${rev < 0 || failures > 0 || troubled ? "" : "?after=" + rev}`, undefined, signal) as GuestReading
            const seen = await ingest(reading)
            if (closed.signal.aborted) return
            // A crowded host answers at once instead of waiting. Asking again at once would only crowd it more.
            const unchanged = reading.rev === rev && Date.now() - asked < 1000
            // Deliver after an outage even when nothing changed, which clears the warning.
            if (reading.rev !== rev || failures > 0 || troubled) onStream(streamOf(reading, seen.saved, seen.match?.opening))
            rev = reading.rev
            failures = 0
            troubled = false
            if (unchanged) await pause(CROWDED_MS, closed.signal)
          } catch (cause) {
            if (closed.signal.aborted) return
            if (cause instanceof GuestRefusal) return onError(cause)
            if (read.signal.aborted) continue
            failures++
            if (failures > 1) onError(cause)
            await pause(RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!, closed.signal)
          }
        }
      }
      void loop()
      return () => { closed.abort(); unwatch(); reports.delete(report) }
    },

    async submit({ matchId, seq, seat, moveData }) {
      const id = tableOf(matchId)
      const saved = load(id)
      if (!saved?.reading) throw new Error("This device has no seat at that table.")
      if (saved.outbox && saved.outbox.turn === seq + 1 && saved.outbox.data !== moveData) {
        throw new Error("This device already signed another move for this turn.")
      }
      const { match } = await verify(saved.reading, null)
      if (!match || match.frame.turn !== seq || saved.seat !== seat) throw new Error("The table moved on. Try again.")
      const event = saved.outbox ?? await host.run(
        signGuestMove(match, host.games[saved.game].rules, seat, moveData, toBytes(saved.key)))
      patch(id, { outbox: event })
      await send(id)
    },

    async rematch(matchId) {
      const id = tableOf(matchId)
      const saved = load(id)
      const table = saved?.reading?.table
      const opponent = saved && table?.seats[saved.seat === 0 ? 1 : 0]
      if (!saved || !table || !opponent) throw new Error("Finish a match on this device before a rematch.")
      const swapped: Seat = saved.seat === 0 ? 1 : 0
      const follow = async (next: Hex): Promise<GuestGrant> => {
        // The opponent opened it and named this device's key, so the seat is already held.
        if (!load(next)) save({ id: next, game: saved.game, seat: swapped, key: saved.key, outbox: null, reading: null })
        try {
          await ingest(await call("GET", `/tables/${next}`) as GuestReading)
        } catch (cause) {
          if (!(cause instanceof GuestRefusal) || load(next)?.reading) throw cause
          forget(next)
          throw new GuestRefusal("rematch", "Your opponent's rematch table is not there. Open a new table and send the link.")
        }
        return grantOf(next, saved.game, load(next)?.seat ?? swapped, false)
      }
      if (table.next) return follow(table.next)
      const { match } = await verify(saved.reading!, null)
      const mine = await openTable(saved.game, swapped, saved.key, opponent)
      const signature = await host.run(signRematch(match!.opening.openingHash, mine.id, toBytes(saved.key)))
      const reading = await call("POST", `/tables/${id}/rematch`, { next: mine.id, seat: saved.seat, signature }) as GuestReading
      await ingest(reading)
      // Both players may press at once. The host keeps the first table and both go there.
      if (!reading.table.next || reading.table.next === mine.id) return mine
      forget(mine.id)
      return follow(reading.table.next)
    },

    list: () => index().flatMap(id => {
      const saved = load(id)
      if (!saved?.reading) return []
      const { events, table } = saved.reading
      return [{ id: saved.id, game: saved.game, seat: saved.seat, moves: events.length,
        waiting: table.seats.includes(null), finished: (events.at(-1)?.result ?? 0) !== 0 }]
    }),

    module: game => host.games[game].rules.runtime,

    async replay(record: MatchRecord) {
      const game = kindOf(record.rulesHash)
      if (game === null) throw new Error("This record uses rules this version of the arcade does not have. Check it with the replay command instead.")
      const { opening, events } = await host.run(replayGuest(
        { id: record.table, rulesHash: record.rulesHash, seats: record.seats }, record.moves, host.games[game].rules))
      const reading: GuestReading = {
        table: { id: record.table, rulesHash: record.rulesHash, seats: record.seats, next: null }, rev: events.length, events
      }
      return { game, stream: streamOf(reading, null, opening) }
    }
  }
}
