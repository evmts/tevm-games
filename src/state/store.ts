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
import { UNSAVED } from "../../network/outbox.ts"
import { fateOf } from "../../sync/sync.mjs"
import { byteHex, decode, describeMove, GAME_COPY, GAME_KINDS, isPaidGame, optionsOf } from "../games.ts"
import { decodeRecord, encodeRecord, parseRecordFile, recordFile, type MatchRecord } from "../record.ts"
import {
  BASE_CHAIN_ID,
  type ArcadePort,
  type Chargeable,
  type Fee,
  type GameKind,
  type GuestGrant,
  type Hex,
  type LobbySummary,
  type MatchesPort,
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
  GuestView,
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
  /** The command that checks a saved match file, for a page that can name its own host. */
  checkCommand?(file: string): string
  /** Put the open free table in the address, so a reload or a bookmark returns to it. */
  showTable?(id: string | null, game: GameKind): void
  /** The invitation to a free table, where the host has a page for it. */
  tableLink?(game: GameKind, id: string): string
  /** The page address without its fragment. Invitations are built on it. */
  readonly origin?: string
  /** The system share sheet, where the device has one. */
  share?(link: string, text: string): Promise<void>
  saveFile?(name: string, text: string): void
  /** Asks for a text file. Null when the person closes the dialog. */
  pickFile?(): Promise<string | null>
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
  /** `null` for a practice table and for a free table. */
  readonly grant: SeatGrant | null
  /** Practice: the seat the computer plays, or `null` when the player moves for both. */
  readonly computer: Seat | null
  /** A free table or a record. `grant` is then `null`. */
  guest: Guest | null
  /** How many moves the board shows. `null` follows the latest one. */
  shown: number | null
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
  pending: { seq: number; seat: Seat; moveData: Hex; state: Hex; delivery: "sending" | "waiting"; saved?: boolean } | null
  queue: Promise<void>
  stop: Unsubscribe | null
}

interface Guest {
  role: GuestView["role"]
  readonly matchId: string
  readonly seat: Seat | null
  copied: boolean
  /** The number of moves played when the reminder was copied. */
  remindedAt: number | null
  recordCopied: boolean
  /** The rematch the opponent opened. */
  next: Hex | null
  opening: MatchStream["opening"]
  joining: boolean
}

interface Waiter {
  readonly afterRev: number
  readonly resolve: (view: ArcadeView | null) => void
}

/** Rejections of `submit` that leave the move undecided. The stream decides it. */
const undecided = (error: unknown): boolean => {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null
  return code === "undelivered" || code === "conflict"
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

const TABLE_ID = /^0x[0-9a-f]{32}$/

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

const isPractice = (table: Table): boolean => table.grant === null && table.guest === null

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
      paid: isPaidGame(game),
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

  /**
   * Loads everything the first screen shows. Never rejects. `resume` false leaves the saved table
   * alone, for a page that opens an invitation or a record instead.
   */
  async start(resume = true): Promise<void> {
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
    if (!resume) {
      this.route = "play"
    } else if (grant !== null) {
      this.route = "play"
      this.openLive(grant)
    } else {
      const saved = this.platform.readStorage(PRACTICE_KEY)
      if (saved !== null) {
        try {
          const record = JSON.parse(saved)
          if (!GAME_KINDS.includes(record.game) || !Array.isArray(record.moves) || record.moves.length > 25) {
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
        if (!grant || this.walletPhase === "loading") break
        if (!this.liveInProgress()) this.openLive(grant)
        else if (this.table?.grant?.matchId !== grant.matchId) this.notice = "Leave your live table before opening another one."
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
        if (intent.game !== null && isPaidGame(intent.game)) {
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
        if (this.table !== null && isPractice(this.table)) this.startPractice(this.table.game, [], this.table.computer)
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
      case "open-guest":
        if (intent.game !== null) void this.openGuest(intent.game, intent.move === 1 ? 1 : 0)
        break
      case "visit-guest":
        if (intent.lobbyId !== null) void this.visitGuest(intent.lobbyId)
        break
      case "join-guest":
        void this.joinGuest()
        break
      case "copy-invite":
        void this.copyFrom("copied", this.inviteLink())
        break
      case "copy-record":
        void this.copyFrom("recordCopied", this.recordLink())
        break
      case "share-invite":
        void this.shareInvite()
        break
      case "remind-opponent":
        void this.remindOpponent()
        break
      case "rematch":
        void this.rematch()
        break
      case "show-move":
        if (this.table !== null && intent.move !== null) {
          const count = this.movesOf(this.table)
          this.table.shown = intent.move < 0 || intent.move >= count ? null : Math.trunc(intent.move)
        }
        break
      case "open-record":
        void this.pickRecord(intent.lobbyId)
        break
      case "save-record":
        this.saveRecord()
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

  private newTable(game: GameKind, grant: SeatGrant | null, computer: Seat | null = null, keepPractice = grant !== null): Table {
    this.closeTable(keepPractice)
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
      guest: null,
      shown: null,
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

  /** `keepPractice` leaves an unfinished practice game in storage. The next plain visit opens it again. */
  private closeTable(keepPractice = false): void {
    this.table?.stop?.()
    if (this.table?.grant) this.platform.writeStorage(SEAT_KEY, null)
    if (this.table && isPractice(this.table) && !keepPractice) this.platform.writeStorage(PRACTICE_KEY, null)
    if (this.table?.guest) this.platform.showTable?.(null, this.table.game)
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
    this.follow(this.newTable(grant.game, grant), grant.matchId, this.port.matches)
  }

  private follow(table: Table, matchId: string, matches: Pick<MatchesPort, "watch">): void {
    table.stop = matches.watch(
      matchId,
      (stream) => {
        // A queued replay must not clear an outage reported after this delivery.
        const interruption = table.interruption
        table.queue = table.queue.then(() =>
          this.replay(table, stream, interruption).catch((error: unknown) => this.failTable(table, messageOf(error)))
        )
      },
      (error) => {
        if (this.table !== table || table.phase === "failed") return
        table.interruption = { message: table.guest === null
          ? `Connection to the match was interrupted: ${messageOf(error)}`
          : error instanceof Error && "code" in error ? messageOf(error) : "Connection lost. Reconnecting. Your place is saved." }
        this.commit()
      }
    )
  }

  /** Derives a live table's state from the canonical event stream. */
  private async replay(table: Table, stream: MatchStream, interruption: Table["interruption"]): Promise<void> {
    const matchId = table.grant?.matchId ?? table.guest?.matchId
    if (this.table !== table || matchId === undefined || stream.matchId !== matchId) return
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
    if (table.pending !== null) {
      const { seq, seat, moveData } = table.pending
      const fate = fateOf({ turn: seq, seat, data: moveData }, events, (event, move) =>
        event.seat === move.seat && event.moveData === move.data)
      if (fate.kind !== "open") table.pending = null
      if (fate.kind === "conflict") {
        table.error = `Another device played this turn first: ${describeMove(table.game, fate.winner.moveData)}. ` +
          `Your move was not used: ${describeMove(table.game, moveData)}.`
      }
    }
    const refused = stream.refused
    if (refused) {
      // The player may have made another move for that turn since. That one is still theirs to sign.
      if (table.pending?.seq === refused.seq && table.pending.moveData === refused.moveData) table.pending = null
      const winner = events[refused.seq]
      const lost = `Your move was not used: ${describeMove(table.game, refused.moveData)}.`
      table.error = winner
        ? `Another device played this turn first: ${describeMove(table.game, winner.moveData)}. ${lost}`
        : `${lost} ${refused.reason}`
    }
    const saved = stream.outbox
    if (saved && table.pending?.seq === saved.seq) table.pending.saved = saved.saved !== false
    if (table.pending === null && saved && saved.seq === events.length && result === 0) {
      const outcome = await this.port.engine.step(table.game, head, saved.seat, saved.moveData)
      if (this.table !== table) return
      if (outcome.ok && table.events === events && table.pending === null) {
        table.pending = { ...saved, state: outcome.state, delivery: "waiting" }
      }
    }
    if (table.guest !== null) {
      table.guest.next = stream.next ?? null
      table.guest.opening = stream.opening
      // The last seat went to somebody else while this visitor was deciding.
      if (table.guest.role === "visitor" && stream.opponentSeated) table.guest.role = "watcher"
    }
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
    const grant = table.grant ?? table.guest
    if (grant !== null ? grant.seat !== seat : table.computer === seat) return
    table.shown = null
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
    const grant = table.grant ?? table.guest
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
      table.pending = { seq, seat, moveData, state: outcome.state, delivery: "sending" }
      table.busy = false
      this.commit()
      try {
        const matches = table.guest === null ? this.port.matches : this.guests()
        await matches.submit({ matchId: grant.matchId, seq, seat, moveData })
      } catch (error) {
        if (this.table === table && table.pending?.seq === seq) {
          if (undecided(error)) table.pending.delivery = "waiting"
          else {
            table.pending = null
            table.error = `Your move was not confirmed: ${messageOf(error)}`
          }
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
  // Free tables and records
  // -------------------------------------------------------------------------

  private guests() {
    if (!this.port.guests) throw new Error("Free tables are not available here. Open the arcade in a browser.")
    return this.port.guests
  }

  private seatGuest(game: GameKind, matchId: string, role: GuestView["role"], seat: Seat | null): Table {
    const table = this.newTable(game, null, null, true)
    table.guest = { role, matchId, seat, copied: false, remindedAt: null, recordCopied: false, next: null, opening: undefined, joining: false }
    this.route = "play"
    return table
  }

  private showGuest(grant: GuestGrant): void {
    const table = this.seatGuest(grant.game, "guest:" + grant.id, grant.seat !== null ? "player" : grant.open ? "visitor" : "watcher", grant.seat)
    this.platform.showTable?.(grant.id, grant.game)
    this.follow(table, "guest:" + grant.id, this.guests())
  }

  /** Runs one request of a free table and reports a failure as a notice. */
  private async guestAction(work: () => Promise<GuestGrant>): Promise<void> {
    if (this.liveInProgress()) {
      this.notice = "Leave your live table before opening another one."
      return this.commit()
    }
    const before = this.table
    try {
      const grant = await work()
      // The player moved on while the request was away.
      if (this.table !== before) return
      this.showGuest(grant)
      this.notice = null
    } catch (error) {
      this.notice = messageOf(error)
      this.route = "play"
    }
    this.commit()
  }

  /** Opens a free table. A failure is the notice of the next snapshot. */
  openGuest(game: GameKind, seat: Seat): Promise<void> {
    return this.guestAction(() => this.guests().open(game, seat))
  }

  private async visitGuest(id: string): Promise<void> {
    const wanted = id.toLowerCase()
    if (this.table?.guest?.matchId === "guest:" + wanted) return
    return this.guestAction(async () => {
      if (!TABLE_ID.test(wanted)) throw new Error("This invitation is incomplete. Ask for the whole link.")
      return this.guests().visit(wanted as Hex)
    })
  }

  private async joinGuest(): Promise<void> {
    const guest = this.table?.guest
    if (!guest || guest.role !== "visitor" || guest.joining) return
    guest.joining = true
    await this.guestAction(() => this.guests().join(guest.matchId.slice(6) as Hex))
    guest.joining = false
    // Somebody else was faster. Look again, now as a watcher.
    if (this.table?.guest === guest) {
      const notice = this.notice
      await this.guestAction(() => this.guests().visit(guest.matchId.slice(6) as Hex))
      this.notice = notice
      this.commit()
    }
  }

  private async rematch(): Promise<void> {
    const table = this.table
    const guest = table?.guest
    if (!table || !guest || guest.role !== "player" || table.phase !== "finished" || guest.joining) return
    guest.joining = true
    await this.guestAction(() => this.guests().rematch(guest.matchId))
    guest.joining = false
  }

  private inviteLink(): string | null {
    const table = this.table, guest = table?.guest
    if (!table || !guest || guest.role === "record") return null
    const id = guest.matchId.slice(6)
    return this.platform.tableLink?.(table.game, id) ?? `${this.platform.origin ?? ""}#/games/t/${id}`
  }

  private recordOf(table: Table): MatchRecord | null {
    const opening = table.guest?.opening
    if (!table.guest || !opening || table.events.length === 0) return null
    return {
      table: table.guest.matchId.slice(6) as Hex, rulesHash: opening.rulesHash, seats: opening.seats,
      moves: table.events.map((event) => ({ seat: event.seat, data: event.moveData, signature: event.signature }))
    }
  }

  private recordLink(): string | null {
    const record = this.table && this.recordOf(this.table)
    return record ? `${this.platform.origin ?? ""}#/games/r/${encodeRecord(record)}` : null
  }

  private async copyFrom(flag: "copied" | "recordCopied", link: string | null): Promise<void> {
    const guest = this.table?.guest
    if (!guest || link === null) return
    try {
      await this.platform.copyText(link)
      guest[flag] = true
    } catch {
      this.notice = "Copy failed. Select the link and copy it by hand."
    }
    this.commit()
  }

  private async shareInvite(): Promise<void> {
    const link = this.inviteLink()
    if (link === null || !this.table || !this.platform.share) return
    // Closing the share sheet rejects. That is not a failure.
    await this.platform.share(link, `Play ${GAME_COPY[this.table.game].name} with me. No account needed.`).catch(() => {})
  }

  private awaitsOpponent(table: Table): boolean {
    const live = table.head === null ? null : decode(table.game, table.head)
    return table.guest?.role === "player" && table.phase === "playing" && table.pending === null &&
      live !== null && live.turn !== table.guest.seat
  }

  /** The two players already share a chat. A message there reaches a phone that closed this page. */
  private async remindOpponent(): Promise<void> {
    const table = this.table, link = this.inviteLink()
    if (!table?.guest || link === null || !this.awaitsOpponent(table)) return
    const text = `Your move in ${GAME_COPY[table.game].name}.`
    if (this.platform.share) return void await this.platform.share(link, text).catch(() => {})
    const move = table.events.length
    try {
      await this.platform.copyText(`${text} ${link}`)
      table.guest.remindedAt = move
    } catch {
      this.notice = "Copy failed. Copy this page’s address and send it to your friend."
    }
    this.commit()
  }

  private saveRecord(): void {
    const table = this.table
    const record = table && this.recordOf(table)
    if (!table || !record || !this.platform.saveFile || !this.port.guests) return
    this.platform.saveFile(`${table.game}-${record.table.slice(2, 10)}.json`, recordFile(record, this.port.guests.module(table.game)))
  }

  private async pickRecord(text: string | null): Promise<void> {
    const source = text ?? await this.platform.pickFile?.() ?? null
    if (source !== null) await this.openRecord(source)
  }

  async openRecord(text: string): Promise<void> {
    if (this.liveInProgress()) {
      this.notice = "Leave your live table before opening a record."
      return this.commit()
    }
    const before = this.table
    try {
      const trimmed = text.trim()
      const record = trimmed.startsWith("{") ? parseRecordFile(trimmed) : decodeRecord(trimmed.split("/").at(-1) ?? "")
      const { game, stream } = await this.guests().replay(record)
      if (this.table !== before) return
      const table = this.seatGuest(game, stream.matchId, "record", null)
      await this.replay(table, stream, null)
      table.shown = 0
      this.notice = null
    } catch (error) {
      this.notice = `This record does not replay. ${messageOf(error)}`
      this.route = "play"
    }
    this.commit()
  }

  private movesOf(table: Table): number {
    return isPractice(table) ? table.local.length : table.events.length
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
      guestTables: this.table === null ? this.guestList() : [],
      canInvite: this.port.guests !== undefined,
      endpoint: this.endpoint,
      notice: this.notice
    }
  }

  private guestList(): ArcadeView["guestTables"] {
    return (this.port.guests?.list() ?? []).map((table) => ({
      id: table.id,
      gameName: GAME_COPY[table.game].name,
      status: table.finished ? `Finished after ${table.moves} moves`
        : table.waiting ? "Waiting for your friend"
        : table.moves === 0 ? "Ready to start"
        : `${table.moves} ${table.moves === 1 ? "move" : "moves"} played`
    }))
  }

  private buildGuest(table: Table): GuestView | null {
    const guest = table.guest
    if (guest === null) return null
    const finished = table.phase === "finished"
    return {
      role: guest.role,
      link: this.inviteLink() ?? "",
      copied: guest.copied,
      canShare: this.platform.share !== undefined,
      remind: !this.awaitsOpponent(table) ? "none" : guest.remindedAt === table.events.length ? "copied" : "offer",
      rematch: guest.role !== "player" || !finished ? "none" : guest.next === null ? "offer" : "ready",
      record: this.recordLink(),
      check: this.platform.checkCommand?.(`${table.game}-${guest.matchId.slice(8, 16)}.json`) ?? null,
      recordCopied: guest.recordCopied
    }
  }

  private buildTable(table: Table): TableView {
    // Earlier positions come from the verified trail, so looking back never asks the host.
    const past = table.shown === null ? undefined : table.trail[table.shown]
    const shown = past ?? table.pending?.state ?? table.head
    const decoded = shown === null ? null : decode(table.game, shown)
    // Against the computer the player holds one seat, as in a live match.
    const seat = table.grant?.seat ?? table.guest?.seat ?? (table.computer === null ? null : table.computer === 0 ? 1 : 0)
    const onlooker = table.guest !== null && table.guest.role !== "player"
    const turn = decoded !== null && table.phase === "playing" ? decoded.turn : null
    const canMove =
      turn !== null && !table.busy && table.pending === null && past === undefined && !onlooker && (seat === null || seat === turn)
    const moves: Array<MoveView> =
      isPractice(table)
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
      matchId: table.grant?.matchId ?? table.guest?.matchId ?? null,
      mode: table.guest !== null ? "guest" : table.grant === null ? "practice" : "live",
      game: table.game,
      gameName: GAME_COPY[table.game].name,
      seat: table.grant?.seat ?? table.guest?.seat ?? null,
      computer: table.computer,
      phase: table.phase,
      status: this.statusOf(table, turn, seat),
      cells: decoded?.cells ?? [],
      remaining: decoded?.remaining ?? 0,
      total: table.total,
      options: canMove && decoded !== null ? optionsOf(table.game, decoded) : [],
      moves,
      result: table.result,
      error: table.interruption?.message ?? table.error,
      guest: this.buildGuest(table),
      shown: past === undefined ? null : table.shown
    }
  }

  private guestStatus(table: Table, guest: Guest, turn: Seat | null): string {
    const player = (seat: number) => guest.seat === null ? (seat === 0 ? "The first player" : "The second player")
      : seat === guest.seat ? "You" : "Your opponent"
    switch (table.phase) {
      case "loading":
        return "Opening the table."
      case "waiting":
        return guest.role === "player" ? "Waiting for your friend to open the link."
          : guest.role === "visitor" ? "You’re invited. The other seat is yours." : "Waiting for a second player."
      case "failed":
        return "This table cannot continue."
      case "finished": {
        if (table.result === 3) return "Draw."
        const name = player(table.result - 1)
        return name === "You" ? "You win." : `${name} wins.`
      }
      case "playing":
        if (table.pending !== null) {
          return table.interruption ? "Your move is saved. It sends when you reconnect." : "Sending your move."
        }
        if (guest.role === "record") return "This match was not finished."
        if (turn === null) return ""
        return player(turn) === "You" ? "Your move." : `${player(turn)} to move.`
    }
  }

  private statusOf(table: Table, turn: Seat | null, seat: Seat | null): string {
    if (table.guest !== null) return this.guestStatus(table, table.guest, turn)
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
        if (table.pending?.delivery === "waiting" && table.pending.saved === false) return UNSAVED
        if (table.pending?.delivery === "waiting") return "Your move is signed and saved. Sending it again."
        if (table.pending !== null) return "Your move is pending confirmation."
        if (seat === null) return `Seat ${turn} to move.`
        if (turn === table.computer) return table.busy ? "The computer is choosing a move." : "The computer is to move."
        return turn === seat ? `Your move. You hold seat ${seat}.` : `Seat ${turn} to move.`
    }
  }
}
