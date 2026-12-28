/**
 * ArcadeStore: all local state, independent of any UI framework.
 *
 * Intents go in through `dispatch`. One immutable `ArcadeView` comes out of
 * `snapshot`. Effect UI and the raylib stage only render that view.
 *
 * Game state is never taken from the network. A live table's state is the
 * result of replaying the canonical signed event stream through
 * `port.engine`, the same engine practice tables use.
 */
import { byteHex, decode, describeMove, GAME_COPY, GAME_KINDS, optionsOf } from "../games.ts"
import {
  BASE_CHAIN_ID,
  type ArcadePort,
  type Chargeable,
  type Fee,
  type GameKind,
  type Hex,
  type LobbySummary,
  type MatchStream,
  type Quote,
  type ResultCode,
  type Seat,
  type SeatGrant,
  type OwnedSeat,
  type AuthoredSeat,
  type SignedEvent,
  type Unsubscribe
} from "../port.ts"
import type {
  ArcadeView,
  CatalogView,
  ConfirmView,
  EndpointView,
  Intent,
  Load,
  MoveView,
  Route,
  TableView,
  Theme
} from "./types.ts"

/** Browser side effects the store needs. Injected so tests run without a DOM. */
export interface Platform {
  readStorage(key: string): string | null
  writeStorage(key: string, value: string | null): void
  applyTheme(theme: Theme): void
  copyText(text: string): Promise<void>
}

const THEME_KEY = "arcade.theme"
const SEAT_KEY = "arcade.seat"
const SAVED_SEATS_KEY = "arcade.wallet-seats.v1"
const PENDING_KEY = "arcade.pending-charges.v1"
const listFromStorage = (raw:string|null): unknown[] => {
  try { const value:unknown = JSON.parse(raw || "[]"); return Array.isArray(value) ? value : [] }
  catch { return [] }
}
const PRACTICE_KEY = "arcade.practice.v1"
/** The computer's seat is saved only when it has one, so records of ordinary practice keep their shape. */
const practiceRecord = (game: GameKind, moves: Table["local"], computer: Seat | null): string =>
  JSON.stringify(computer === null ? { game, moves } : { game, moves, computer })
const THEMES: ReadonlyArray<Theme> = ["system", "light", "dark"]

interface Confirm {
  readonly action: Chargeable
  readonly game: GameKind
  phase: ConfirmView["phase"]
  quote: Quote | null
  fee: string | null
  txHash: string | null
  error: string | null
}

interface Table {
  agentConfig: string | null
  readonly game: GameKind
  /** `null` for a practice table. */
  readonly grant: SeatGrant | null
  /** Practice: the seat the computer plays, or `null` when the player moves for both. */
  readonly computer: Seat | null
  phase: TableView["phase"]
  /** Practice: the current state. Live: the replay of every confirmed event. */
  head: Hex | null
  total: number
  result: ResultCode
  busy: boolean
  error: string | null
  interruption: { message: string } | null
  /** Practice moves. */
  local: Array<{ seat: Seat; moveData: Hex }>
  /** Live: the confirmed events and the state after each prefix. */
  events: ReadonlyArray<SignedEvent>
  trail: Array<Hex>
  /** Live: the local player's move, applied locally, not yet in the stream. */
  pending: { seq: number; seat: Seat; moveData: Hex; state: Hex } | null
  queue: Promise<void>
  stop: Unsubscribe | null
}

interface Waiter {
  readonly afterRev: number
  readonly resolve: (view: ArcadeView | null) => void
}

const messageOf = (error: unknown): string =>
  error instanceof Error && error.message !== "" ? error.message : String(error)

const formatUnits = (amount: string, decimals: number): string => {
  if (!/^\d+$/.test(amount) || !Number.isInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new Error("The runtime returned a malformed fee.")
  }
  const padded = amount.padStart(decimals + 1, "0")
  const whole = BigInt(padded.slice(0, padded.length - decimals)).toString()
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, "")
  return fraction === "" ? whole : `${whole}.${fraction}`
}

/** Formats a fee, and refuses any charge that is not on Base. */
export const formatFee = (fee: Fee): string => {
  if (fee.chainId !== BASE_CHAIN_ID) {
    throw new Error(`Refused a charge on chain ${fee.chainId}. Arcade charges on Base only.`)
  }
  return `${formatUnits(fee.amount, fee.decimals)} ${fee.symbol}`
}

const shortHex = (hex: string): string =>
  hex.length > 13 ? `${hex.slice(0, 6)}…${hex.slice(-4)}` : hex

const sameEvent = (a: SignedEvent, b: SignedEvent): boolean =>
  a.seq === b.seq &&
  a.seat === b.seat &&
  a.moveData.toLowerCase() === b.moveData.toLowerCase() &&
  a.signature.toLowerCase() === b.signature.toLowerCase()

const parseGrant = (raw: string | null): SeatGrant | null => {
  if (raw === null) return null
  try {
    const value = JSON.parse(raw) as Partial<SeatGrant> | null
    if (
      value !== null &&
      typeof value === "object" &&
      typeof value.matchId === "string" &&
      (value.game === "lines" || value.game === "takeaway") &&
      (value.seat === 0 || value.seat === 1)
    ) {
      return { matchId: value.matchId, game: value.game, seat: value.seat }
    }
  } catch {
    // Unreadable storage is the same as no saved seat.
  }
  return null
}

export class ArcadeStore {
  private rev = 0
  private cached: ArcadeView | null = null
  private waiter: Waiter | null = null

  private route: Route = "explore"
  private theme: Theme = "system"
  private notice: string | null = null
  private owned: OwnedSeat[] = []
  private ownedAuthored: AuthoredSeat[] = []
  private pendingCharges: Hex[] = []
  private walletPhase: Load = "idle"
  private credit: string | null = null
  private authored: ArcadeView["authored"] = []
  private catalog: Array<CatalogView>
  private lobbies: { phase: Load; items: ReadonlyArray<LobbySummary>; error: string | null } = {
    phase: "idle",
    items: [],
    error: null
  }
  private lobbyRequest = 0
  private confirm: Confirm | null = null
  private table: Table | null = null
  private endpoint: EndpointView = { phase: "idle", url: null, copied: false, error: null }

  private readonly port: ArcadePort
  private readonly platform: Platform

  constructor(port: ArcadePort, platform: Platform) {
    this.port = port
    this.platform = platform
    this.catalog = GAME_KINDS.map((game) => ({
      game,
      name: GAME_COPY[game].name,
      rule: GAME_COPY[game].rule,
      phase: "loading",
      cells: [],
      total: 0
    }))
    const saved = platform.readStorage(THEME_KEY)
    if (saved === "light" || saved === "dark") this.theme = saved
    platform.applyTheme(this.theme)
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  /** Loads everything the first screen shows. Never rejects. */
  async start(): Promise<void> {
    this.owned = listFromStorage(this.platform.readStorage(SAVED_SEATS_KEY)).flatMap(raw => {
      const grant = parseGrant(JSON.stringify(raw))
      return grant ? [{...grant, refundable:false}] : []
    })
    this.ownedAuthored = listFromStorage(this.platform.readStorage(SAVED_SEATS_KEY+".authored")).flatMap(raw => {
      const seat = raw as Partial<AuthoredSeat> | null
      return seat && typeof seat.matchId === "string" && /^8453:0x[0-9a-f]{40}:[1-9][0-9]*$/.test(seat.matchId) &&
        typeof seat.gameId === "string" && /^0x[0-9a-f]{64}$/.test(seat.gameId) && (seat.seat === 0 || seat.seat === 1)
        ? [{matchId:seat.matchId,gameId:seat.gameId,seat:seat.seat,refundable:false}] : []
    })
    this.pendingCharges = listFromStorage(this.platform.readStorage(PENDING_KEY))
      .filter((hash): hash is Hex => typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash))
    if (this.pendingCharges.length) this.route = "play"
    const grant = parseGrant(this.platform.readStorage(SEAT_KEY))
    if (grant !== null) {
      this.route = "play"
      this.openLive(grant)
    } else {
      const saved = this.platform.readStorage(PRACTICE_KEY)
      if (saved !== null) {
        try {
          const record = JSON.parse(saved)
          if (!GAME_KINDS.includes(record.game) || !Array.isArray(record.moves) || record.moves.length > 13) {
            throw new Error("Invalid practice record")
          }
          this.startPractice(record.game, record.moves, record.computer === 0 || record.computer === 1 ? record.computer : null)
        } catch {
          this.notice = "Saved practice could not be opened."
        }
      }
    }
    await Promise.all([this.loadAuthored(), this.loadCatalog(), this.refreshLobbies(), this.loadEndpoint()])
  }

  snapshot(): ArcadeView {
    if (this.cached === null) this.cached = this.build()
    return this.cached
  }

  /**
   * Apply `intent`, then resolve with the next view newer than `afterRev`.
   * Only one caller waits at a time: a new call resolves the previous
   * waiter with `null`, as does aborting `signal`.
   */
  turn(intent: Intent, afterRev: number, signal?: AbortSignal): Promise<ArcadeView | null> {
    const previous = this.waiter
    this.waiter = null
    previous?.resolve(null)
    this.dispatch(intent)
    if (this.rev > afterRev) return Promise.resolve(this.snapshot())
    return new Promise((resolve) => {
      const onAbort = (): void => {
        if (this.waiter === waiter) this.waiter = null
        resolve(null)
      }
      const waiter: Waiter = {
        afterRev,
        resolve: (view) => {
          signal?.removeEventListener("abort", onAbort)
          resolve(view)
        }
      }
      if (signal?.aborted) return resolve(null)
      signal?.addEventListener("abort", onAbort, { once: true })
      this.waiter = waiter
    })
  }

  /** Starts the work an intent asks for. Every intent except `sync` produces a new view. */
  dispatch(intent: Intent): void {
    switch (intent.kind) {
      case "sync":
        return
      case "navigate":
        if (intent.route !== null) this.navigate(intent.route)
        break
      case "cycle-theme":
        this.theme = THEMES[(THEMES.indexOf(this.theme) + 1) % THEMES.length] ?? "system"
        this.platform.writeStorage(THEME_KEY, this.theme === "system" ? null : this.theme)
        this.platform.applyTheme(this.theme)
        break
      case "recover-seats":
        void this.walletAction()
        break
      case "resume-seat": {
        const grant = this.owned.find(seat => seat.matchId === intent.lobbyId)
        if (grant && this.walletPhase !== "loading") this.openLive(grant)
        break
      }
      case "refund-seat":
        if (intent.lobbyId && [...this.owned,...this.ownedAuthored].some(seat => seat.matchId === intent.lobbyId && seat.refundable)) {
          void this.walletAction("refund",intent.lobbyId)
        }
        break
      case "withdraw-credit":
        if (this.credit) void this.walletAction("withdraw")
        break
      case "refresh-lobbies":
        void this.refreshLobbies()
        break
      case "request-create-zk":
      case "request-create":
        if (intent.game !== null) {
          void this.requestCharge({ kind: "create-lobby", game: intent.game, proof: intent.kind === "request-create-zk" ? 1 : 0 }, intent.game)
        }
        break
      case "request-join": {
        const lobby = this.lobbies.items.find((item) => item.lobbyId === intent.lobbyId)
        if (lobby !== undefined) {
          void this.requestCharge({ kind: "join-lobby", lobbyId: lobby.lobbyId }, lobby.game)
        }
        break
      }
      case "retry-charge":
        if (this.confirm?.phase === "failed") {
          void this.requestCharge(this.confirm.action, this.confirm.game)
        }
        break
      case "confirm-charge":
        void this.settleCharge()
        break
      case "cancel-charge":
        if (this.confirm !== null && this.confirm.phase !== "pending") this.confirm = null
        break
      case "start-practice":
        if (intent.game !== null) this.startPractice(intent.game)
        break
      case "play-computer":
        if (intent.game !== null) this.startPractice(intent.game, [], 1)
        break
      case "restart-practice":
        if (this.table !== null && this.table.grant === null) this.startPractice(this.table.game, [], this.table.computer)
        break
      case "play-move":
        if (intent.move !== null) void this.playMove(intent.move)
        break
      case "leave-table":
        this.closeTable()
        break
      case "load-endpoint":
        void this.loadEndpoint()
        break
      case "copy-endpoint":
        void this.copyEndpoint()
        break
      case "dismiss-notice":
        this.notice = null
        break
    }
    this.commit()
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private commit(): void {
    this.rev += 1
    this.cached = null
    const waiter = this.waiter
    if (waiter !== null && this.rev > waiter.afterRev) {
      this.waiter = null
      waiter.resolve(this.snapshot())
    }
  }

  private navigate(route: Route): void {
    this.route = route
    if (route === "explore" && this.lobbies.phase !== "loading") void this.refreshLobbies()
    if (route === "create" && this.endpoint.phase !== "ready" && this.endpoint.phase !== "loading") {
      void this.loadEndpoint()
    }
  }

  private liveInProgress(): boolean {
    const table = this.table
    return table !== null && table.grant !== null && table.phase !== "finished" && table.phase !== "failed"
  }

  private async loadAuthored(): Promise<void> {
    this.authored = await this.port.agent.games()
    this.commit()
  }

  private async loadCatalog(): Promise<void> {
    await Promise.all(
      this.catalog.map(async (entry, index) => {
        let next: CatalogView = { ...entry, phase: "failed" }
        try {
          const decoded = decode(entry.game, await this.port.engine.initial(entry.game))
          if (decoded !== null) {
            next = { ...entry, phase: "ready", cells: decoded.cells, total: decoded.remaining }
          }
        } catch {
          // The card shows "Engine unavailable".
        }
        this.catalog[index] = next
        this.commit()
      })
    )
  }

  async refreshLobbies(): Promise<void> {
    const request = ++this.lobbyRequest
    this.lobbies = { ...this.lobbies, phase: "loading", error: null }
    this.commit()
    try {
      const items = await this.port.lobbies.list()
      if (request !== this.lobbyRequest) return
      const onBase = items.filter((item) => {
        if (item.joinFee === null) return true
        try {
          formatFee(item.joinFee)
          return true
        } catch {
          return false
        }
      })
      if (onBase.length !== items.length) {
        this.notice = `Hid ${items.length - onBase.length} table(s) whose fee is malformed or not on Base.`
      }
      this.lobbies = { phase: "ready", items: onBase, error: null }
    } catch (error) {
      if (request !== this.lobbyRequest) return
      this.lobbies = { phase: "failed", items: [], error: messageOf(error) }
    }
    this.commit()
  }

  private async loadEndpoint(): Promise<void> {
    this.endpoint = { phase: "loading", url: null, copied: false, error: null }
    this.commit()
    try {
      const endpoint = await this.port.agent.endpoint()
      this.endpoint = { phase: "ready", url: endpoint?.url ?? null, copied: false, error: null }
    } catch (error) {
      this.endpoint = { phase: "failed", url: null, copied: false, error: messageOf(error) }
    }
    this.commit()
  }

  private async copyEndpoint(): Promise<void> {
    const url = this.endpoint.url
    if (url === null) return
    try {
      await this.platform.copyText(url)
      this.endpoint = { ...this.endpoint, copied: true }
    } catch {
      this.notice = "Copy failed. Select the endpoint and copy it by hand."
    }
    this.commit()
  }

  private persistPending(hashes: Hex[]): void {
    this.pendingCharges = hashes
    this.platform.writeStorage(PENDING_KEY,JSON.stringify(hashes))
  }

  private async walletAction(action?: "refund" | "withdraw", matchId?: string): Promise<void> {
    if (this.walletPhase === "loading" || this.confirm?.phase === "pending") return
    this.walletPhase = "loading"
    this.commit()
    try {
      if (action === "refund" && matchId) await this.port.lobbies.refund(matchId)
      if (action === "withdraw") await this.port.lobbies.withdraw()
      const wallet = await this.port.lobbies.recover(this.pendingCharges)
      this.owned = [...wallet.seats]
      this.ownedAuthored = [...wallet.authored]
      this.platform.writeStorage(SAVED_SEATS_KEY+".authored",JSON.stringify(this.ownedAuthored))
      this.platform.writeStorage(SAVED_SEATS_KEY,JSON.stringify(this.owned))
      this.persistPending(this.pendingCharges.filter(hash => !wallet.confirmed.includes(hash)))
      this.credit = wallet.credit ? formatFee(wallet.credit) : null
      if (this.table?.grant) {
        const current = this.owned.find(seat => seat.matchId === this.table?.grant?.matchId)
        if (current) this.openLive(current)
        else this.closeTable()
      }
      this.walletPhase = "ready"
      if (this.confirm?.phase === "failed" && this.confirm.txHash) this.confirm = null
      this.notice = action === "refund" ? "Refund credited on Base." : action === "withdraw" ? "Credit withdrawn." : null
    } catch (error) {
      this.walletPhase = "failed"
      this.notice = messageOf(error)
    }
    this.commit()
  }

  private async requestCharge(action: Chargeable, game: GameKind): Promise<void> {
    if (this.confirm?.phase === "pending") return
    if (this.liveInProgress()) {
      this.notice = "Leave your live table before taking another seat."
      return
    }
    const confirm: Confirm = {
      action,
      game,
      phase: "quoting",
      quote: null,
      fee: null,
      txHash: null,
      error: null
    }
    this.confirm = confirm
    this.commit()
    try {
      const quote = await this.port.lobbies.quote(action)
      if (this.confirm !== confirm) return
      confirm.fee = quote.fee === null ? null : formatFee(quote.fee)
      confirm.quote = quote
      confirm.phase = "ready"
    } catch (error) {
      if (this.confirm !== confirm) return
      confirm.phase = "failed"
      confirm.error = messageOf(error)
    }
    this.commit()
  }

  private async settleCharge(): Promise<void> {
    const confirm = this.confirm
    if (confirm === null || confirm.phase !== "ready" || confirm.quote === null) return
    const quoteId = confirm.quote.quoteId
    confirm.phase = "pending"
    this.commit()
    const onSubmitted = (txHash: Hex | null): void => {
      if (this.confirm !== confirm || confirm.phase !== "pending") return
      confirm.txHash = txHash
      if (txHash && !this.pendingCharges.includes(txHash)) this.persistPending([...this.pendingCharges,txHash])
      this.commit()
    }
    try {
      const grant =
        confirm.action.kind === "join-lobby"
          ? await this.port.lobbies.join({ lobbyId: confirm.action.lobbyId, quoteId }, onSubmitted)
          : await this.port.lobbies.create({ game: confirm.action.game, quoteId }, onSubmitted)
      if (confirm.txHash) this.persistPending(this.pendingCharges.filter(hash=>hash !== confirm.txHash))
      this.confirm = null
      this.notice =
        confirm.fee === null
          ? `Seat ${grant.seat} confirmed. No charge.`
          : `Charge of ${confirm.fee} confirmed on Base. You hold seat ${grant.seat}.`
      this.route = "play"
      this.openLive(grant)
      void this.refreshLobbies()
    } catch (error) {
      confirm.phase = "failed"
      confirm.error = messageOf(error)
    }
    this.commit()
  }

  private newTable(game: GameKind, grant: SeatGrant | null, computer: Seat | null = null): Table {
    this.closeTable()
    if (grant !== null) {
      this.platform.writeStorage(SEAT_KEY, JSON.stringify(grant))
      if (!this.owned.some(seat => seat.matchId === grant.matchId)) {
        this.owned = [...this.owned, {...grant,refundable:false}]
        this.platform.writeStorage(SAVED_SEATS_KEY,JSON.stringify(this.owned))
      }
    }
    const table: Table = {
      agentConfig: null,
      game,
      grant,
      computer,
      phase: "loading",
      head: null,
      total: 0,
      result: 0,
      busy: false,
      error: null,
      interruption: null,
      local: [],
      events: [],
      trail: [],
      pending: null,
      queue: Promise.resolve(),
      stop: null
    }
    this.table = table
    void this.port.agent.endpoint(game).then(endpoint => {
      if (this.table === table && endpoint) {
        table.agentConfig = endpoint.url
        this.commit()
      }
    }).catch(() => { /* A game can be played without an agent connection. */ })
    return table
  }

  private closeTable(): void {
    this.table?.stop?.()
    if (this.table?.grant) this.platform.writeStorage(SEAT_KEY, null)
    if (this.table && !this.table.grant) this.platform.writeStorage(PRACTICE_KEY, null)
    this.table = null
  }

  private failTable(table: Table, error: string): void {
    if (this.table !== table) return
    table.interruption = null
    table.phase = "failed"
    table.error = error
    this.commit()
  }

  /** `computer` is the seat the computer plays. The player moves for every other seat. */
  async startPractice(game: GameKind, moves: Table["local"] = [], computer: Seat | null = null): Promise<void> {
    if (this.liveInProgress()) {
      this.notice = "Leave your live table before starting practice."
      return
    }
    if (computer !== null && this.port.engine.choose === undefined) {
      this.notice = "This arcade has no computer player."
      return
    }
    const table = this.newTable(game, null, computer)
    this.route = "play"
    await (async () => {
      try {
        const initial = await this.port.engine.initial(game)
        if (this.table !== table) return
        const decoded = decode(game, initial)
        if (decoded === null) {
          return this.failTable(table, `The engine returned a state that is not a ${GAME_COPY[game].name} board.`)
        }
        let state = initial
        for (const move of moves) {
          const next = await this.port.engine.step(game, state, move.seat, move.moveData)
          if (!next.ok) throw new Error("Invalid move in saved practice.")
          state = next.state
        }
        const result = await this.port.engine.result(game, state)
        if (this.table !== table) return
        table.head = state
        table.local = moves
        table.result = result
        table.total = decoded.remaining
        table.phase = result === 0 ? "playing" : "finished"
        this.platform.writeStorage(PRACTICE_KEY, practiceRecord(game, moves, computer))
        this.commit()
      } catch (error) {
        this.failTable(table, messageOf(error))
      }
    })()
    // A saved table can end where the computer is to move.
    await this.answer(table)
  }

  private openLive(grant: SeatGrant): void {
    const table = this.newTable(grant.game, grant)
    table.stop = this.port.matches.watch(
      grant.matchId,
      (stream) => {
        // A queued replay must not clear an outage reported after this delivery.
        const interruption = table.interruption
        table.queue = table.queue.then(() =>
          this.replay(table, stream, interruption).catch((error: unknown) => this.failTable(table, messageOf(error)))
        )
      },
      (error) => {
        if (this.table !== table || table.phase === "failed") return
        table.interruption = { message: `Connection to the match was interrupted: ${messageOf(error)}` }
        this.commit()
      }
    )
  }

  /** Derives a live table's state from the canonical event stream. */
  private async replay(table: Table, stream: MatchStream, interruption: Table["interruption"]): Promise<void> {
    const grant = table.grant
    if (this.table !== table || grant === null || stream.matchId !== grant.matchId) return
    if (table.phase === "failed") return
    const events = stream.events
    if (events.some((event, index) => event.seq !== index)) {
      return this.failTable(table, "The event stream is out of order. Refusing to show unverified state.")
    }
    let keep = 0
    while (
      keep < table.events.length &&
      keep < events.length &&
      sameEvent(table.events[keep] as SignedEvent, events[keep] as SignedEvent)
    ) {
      keep += 1
    }
    const trail = table.trail.slice(0, keep + 1)
    if (trail.length === 0) trail.push(await this.port.engine.initial(table.game))
    for (let index = keep; index < events.length; index += 1) {
      const event = events[index] as SignedEvent
      const outcome = await this.port.engine.step(table.game, trail[index] as Hex, event.seat, event.moveData)
      if (!outcome.ok) {
        return this.failTable(
          table,
          `Event ${index} does not replay (${outcome.reason}). Refusing to show unverified state.`
        )
      }
      trail.push(outcome.state)
    }
    const head = trail[trail.length - 1] as Hex
    const result = await this.port.engine.result(table.game, head)
    if (this.table !== table) return
    const first = decode(table.game, trail[0] as Hex)
    if (first === null || decode(table.game, head) === null) {
      return this.failTable(table, `The replayed state is not a ${GAME_COPY[table.game].name} board.`)
    }
    if (table.interruption === interruption) table.interruption = null
    table.events = events
    table.trail = trail
    table.head = head
    table.total = first.remaining
    table.result = result
    if (table.pending !== null && events.length > table.pending.seq) table.pending = null
    table.phase = result !== 0 ? "finished" : stream.opponentSeated ? "playing" : "waiting"
    this.commit()
  }

  async playMove(move: number): Promise<void> {
    const table = this.table
    if (table === null || table.phase !== "playing" || table.busy || table.pending !== null) return
    const base = table.head
    if (base === null || !Number.isInteger(move) || move < 0 || move > 255) return
    const decoded = decode(table.game, base)
    if (decoded === null) return
    const seat = decoded.turn
    const grant = table.grant
    if (grant !== null ? grant.seat !== seat : table.computer === seat) return
    await this.advance(table, base, seat, byteHex(move))
    await this.answer(table)
  }

  /** Plays the computer's seat while it is to move. Its move passes the same rules check as the player's. */
  private async answer(table: Table): Promise<void> {
    while (this.table === table && table.computer !== null && table.phase === "playing" && !table.busy) {
      const base = table.head
      if (base === null || decode(table.game, base)?.turn !== table.computer) return
      table.busy = true
      this.commit()
      let move: { seat: Seat; moveData: Hex } | null = null
      try {
        move = (await this.port.engine.choose?.(table.game, base)) ?? null
        if (move?.seat !== table.computer) throw new Error("It answered for another seat.")
      } catch (error) {
        move = null
        table.error = `The computer could not move: ${messageOf(error)}`
      }
      table.busy = false
      // The player left or restarted while the computer was thinking.
      if (this.table !== table) return
      if (move === null) return this.commit()
      await this.advance(table, base, move.seat, move.moveData)
      if (table.head === base) return
    }
  }

  /** Applies one move at the open table: at once in practice, through the relay in a live match. */
  private async advance(table: Table, base: Hex, seat: Seat, moveData: Hex): Promise<void> {
    const grant = table.grant
    table.busy = true
    table.error = null
    this.commit()
    try {
      const outcome = await this.port.engine.step(table.game, base, seat, moveData)
      if (this.table !== table) return
      if (!outcome.ok) {
        table.error = `The engine rejected that move: ${outcome.reason}`
        return
      }
      if (table.head !== base) {
        table.error = "The table moved on. Try again."
        return
      }
      if (grant === null) {
        const result = await this.port.engine.result(table.game, outcome.state)
        if (this.table !== table) return
        table.head = outcome.state
        table.local.push({ seat, moveData })
        this.platform.writeStorage(PRACTICE_KEY, practiceRecord(table.game, table.local, table.computer))
        table.result = result
        if (result !== 0) table.phase = "finished"
        return
      }
      const seq = table.events.length
      table.pending = { seq, seat, moveData, state: outcome.state }
      table.busy = false
      this.commit()
      try {
        await this.port.matches.submit({ matchId: grant.matchId, seq, seat, moveData })
      } catch (error) {
        if (this.table === table && table.pending?.seq === seq) {
          table.pending = null
          table.error = `Your move was not confirmed: ${messageOf(error)}`
        }
      }
    } catch (error) {
      if (this.table === table) table.error = messageOf(error)
    } finally {
      if (this.table === table) {
        table.busy = false
        this.commit()
      }
    }
  }

  // -------------------------------------------------------------------------
  // View
  // -------------------------------------------------------------------------

  private build(): ArcadeView {
    const confirm = this.confirm
    return {
      rev: this.rev,
      route: this.route,
      theme: this.theme,
      walletTables:{seats:this.owned,authored:this.ownedAuthored,phase:this.walletPhase,credit:this.credit,pending:this.pendingCharges},
      authored: this.authored,
      catalog: [...this.catalog],
      lobbies: {
        phase: this.lobbies.phase,
        error: this.lobbies.error,
        items: this.lobbies.items.map((item) => ({
          lobbyId: item.lobbyId,
          game: item.game,
          gameName: GAME_COPY[item.game].name,
          host: shortHex(item.host),
          fee: item.joinFee === null ? null : formatFee(item.joinFee)
        }))
      },
      confirm:
        confirm === null
          ? null
          : {
              kind: confirm.action.kind,
              gameName: GAME_COPY[confirm.game].name,
              phase: confirm.phase,
              fee: confirm.fee,
              txHash: confirm.txHash === null ? null : shortHex(confirm.txHash),
              error: confirm.error
            },
      table: this.table === null ? null : this.buildTable(this.table),
      endpoint: this.endpoint,
      notice: this.notice
    }
  }

  private buildTable(table: Table): TableView {
    const shown = table.pending?.state ?? table.head
    const decoded = shown === null ? null : decode(table.game, shown)
    // Against the computer the player holds one seat, as in a live match.
    const seat = table.grant?.seat ?? (table.computer === null ? null : table.computer === 0 ? 1 : 0)
    const turn = decoded !== null && table.phase === "playing" ? decoded.turn : null
    const canMove =
      turn !== null && !table.busy && table.pending === null && (seat === null || seat === turn)
    const moves: Array<MoveView> =
      table.grant === null
        ? table.local.map((move, seq) => ({
            seq,
            seat: move.seat,
            label: describeMove(table.game, move.moveData),
            status: "local"
          }))
        : table.events.map((event) => ({
            seq: event.seq,
            seat: event.seat,
            label: describeMove(table.game, event.moveData),
            status: "confirmed"
          }))
    if (table.pending !== null) {
      moves.push({
        seq: table.pending.seq,
        seat: table.pending.seat,
        label: describeMove(table.game, table.pending.moveData),
        status: "pending"
      })
    }
    return {
      agentConfig: table.agentConfig,
      matchId: table.grant?.matchId ?? null,
      mode: table.grant === null ? "practice" : "live",
      game: table.game,
      gameName: GAME_COPY[table.game].name,
      seat: table.grant?.seat ?? null,
      computer: table.computer,
      phase: table.phase,
      status: this.statusOf(table, turn, seat),
      cells: decoded?.cells ?? [],
      remaining: decoded?.remaining ?? 0,
      total: table.total,
      options: canMove && decoded !== null ? optionsOf(table.game, decoded) : [],
      moves,
      result: table.result,
      error: table.interruption?.message ?? table.error
    }
  }

  private statusOf(table: Table, turn: Seat | null, seat: Seat | null): string {
    switch (table.phase) {
      case "loading":
        return "Setting up the table."
      case "waiting":
        return `You hold seat ${seat}. Waiting for an opponent.`
      case "failed":
        return "This table cannot continue."
      case "finished": {
        if (table.result === 3) return "Draw."
        const winner = table.result - 1
        if (winner === table.computer) return "The computer wins."
        return seat !== null && winner === seat ? "You win." : `Seat ${winner} wins.`
      }
      case "playing":
        if (table.pending !== null) return "Your move is pending confirmation."
        if (seat === null) return `Seat ${turn} to move.`
        if (turn === table.computer) return table.busy ? "The computer is choosing a move." : "The computer is to move."
        return turn === seat ? `Your move. You hold seat ${seat}.` : `Seat ${turn} to move.`
    }
  }
}
