/**
 * ArcadePort: the only boundary between the Arcade UI and the game runtime.
 *
 * The UI owns no rules, no lobbies, no fees and no endpoints. Every one of
 * those values enters through this port. The integration layer (Tevm engine,
 * @smthrs/flow workflows, wallet) implements `ArcadePort` and injects it with
 * `providePort`, or returns it from `connect` in `src/wire.ts`.
 *
 * The port is plain TypeScript: Promises, callbacks, JSON-safe values. It
 * imports nothing, so any runtime can implement it.
 */

/** 0x-prefixed, lower-case or mixed-case hex. Byte strings have even length. */
export type Hex = `0x${string}`

/** Seat numbers are 0 and 1, exactly as the game ABI's `uint8 seat`. */
export type Seat = 0 | 1

/** The two games this UI renders with bespoke boards. */
export type GameKind = "lines" | "takeaway"

/** `result(bytes)`: 0 ongoing, 1 seat 0 wins, 2 seat 1 wins, 3 draw. */
export type ResultCode = 0 | 1 | 2 | 3

/** Every charge is on Base mainnet. The UI refuses any other chain id. */
export const BASE_CHAIN_ID = 8453 as const

export type Unsubscribe = () => void

// ---------------------------------------------------------------------------
// Engine: the Zig game module, executed in wasmi.
// ---------------------------------------------------------------------------

/**
 * `ok: false` is a revert of `step` (an illegal move). A rejected Promise is
 * an infrastructure failure (the VM could not run).
 */
export type StepOutcome =
  | { readonly ok: true; readonly state: Hex }
  | { readonly ok: false; readonly reason: string }

/**
 * One method per function of the generic game ABI:
 *
 *   game_initial() -> state length
 *   game_step(stateLen, seat, moveLen) -> next state length
 *   game_result(stateLen) -> result code
 *
 * Implementations MUST execute the same WASM module the opening commits to. The UI
 * uses this engine for practice tables, for previews, for local move checks
 * and for replaying every live event stream.
 */
export interface EnginePort {
  initial(game: GameKind): Promise<Hex>
  step(game: GameKind, state: Hex, seat: Seat, moveData: Hex): Promise<StepOutcome>
  result(game: GameKind, state: Hex): Promise<ResultCode>
}

// ---------------------------------------------------------------------------
// Charges: fees only, on Base only. There are no wagers.
// ---------------------------------------------------------------------------

export interface Fee {
  /** MUST be 8453. A lobby or quote with any other value is refused. */
  readonly chainId: number
  /** Unsigned integer in base units, as a decimal string. */
  readonly amount: string
  readonly decimals: number
  readonly symbol: string
}

/** A binding quote. `fee: null` means the action is free. */
export interface Quote {
  readonly quoteId: string
  readonly fee: Fee | null
}

export type Chargeable =
  | { readonly kind: "create-lobby"; readonly game: GameKind; readonly proof?: 0 | 1 }
  | { readonly kind: "join-lobby"; readonly lobbyId: string }

// ---------------------------------------------------------------------------
// Lobbies
// ---------------------------------------------------------------------------

export interface LobbySummary {
  readonly lobbyId: string
  readonly game: GameKind
  /** Address of the account that opened the table. */
  readonly host: Hex
  /** Indicative fee shown in the list. The binding value comes from `quote`. */
  readonly joinFee: Fee | null
}

/** The seat the local player holds in a match. */
export interface SeatGrant {
  readonly matchId: string
  readonly game: GameKind
  readonly seat: Seat
}

export interface OwnedSeat extends SeatGrant {
  readonly refundable: boolean
}
export interface AuthoredSeat {
  readonly matchId: string
  readonly gameId: Hex
  readonly seat: Seat
  readonly refundable: boolean
}
export interface WalletTables {
  readonly authored: ReadonlyArray<AuthoredSeat>
  readonly seats: ReadonlyArray<OwnedSeat>
  readonly credit: Fee | null
  readonly confirmed: ReadonlyArray<Hex>
}
export interface LobbiesPort {
  recover(pending: ReadonlyArray<Hex>): Promise<WalletTables>
  refund(matchId: string): Promise<void>
  withdraw(): Promise<void>

  /** Lobbies the local player can join right now. */
  list(): Promise<ReadonlyArray<LobbySummary>>

  /** Called when the player asks to create or join, before any charge. */
  quote(action: Chargeable): Promise<Quote>

  /**
   * Called only after the player confirms the quoted fee in the UI.
   *
   * - Call `onSubmitted` once the charge transaction is broadcast (`null`
   *   when the action is free or no hash is available). The UI shows
   *   "pending" from the call until the Promise settles.
   * - Resolve when the charge is confirmed on Base and the seat is granted.
   * - Reject if the player declines in the wallet, the quote expired, or the
   *   charge failed. The UI shows the message and charges nothing itself.
   */
  create(
    input: { readonly game: GameKind; readonly quoteId: string },
    onSubmitted: (txHash: Hex | null) => void
  ): Promise<SeatGrant>
  join(
    input: { readonly lobbyId: string; readonly quoteId: string },
    onSubmitted: (txHash: Hex | null) => void
  ): Promise<SeatGrant>
}

// ---------------------------------------------------------------------------
// Matches: the canonical signed event stream
// ---------------------------------------------------------------------------

/** One signed move. The port MUST verify `signature` before delivering it. */
export interface SignedEvent {
  /** Position in the stream. `events[i].seq === i`. */
  readonly seq: number
  readonly seat: Seat
  /** Passed unchanged to `step` as `moveData`. */
  readonly moveData: Hex
  readonly signer: Hex
  readonly signature: Hex
}

/**
 * The canonical stream of one match. It carries events, never game state:
 * the UI derives state by replaying `events` through `EnginePort`.
 */
export interface MatchStream {
  readonly opening?: import("../channel/Channel.vibe").Opening
  readonly matchId: string
  /** False while the table still waits for its second player. */
  readonly opponentSeated: boolean
  /** The full canonical prefix, in order. */
  readonly events: ReadonlyArray<SignedEvent>
  /** A move this device signed for the next turn that the hub has not confirmed yet. */
  readonly outbox?: { readonly seq: number; readonly seat: Seat; readonly moveData: Hex } | null
}

export interface MatchesPort {
  /**
   * Deliver the current stream promptly, then again after every change.
   * Each delivery carries the full canonical stream. `onError` reports a
   * broken subscription; the port may keep delivering afterwards.
   */
  watch(
    matchId: string,
    onStream: (stream: MatchStream) => void,
    onError: (error: unknown) => void
  ): Unsubscribe

  /**
   * Sign and submit the local player's move as event `seq`.
   * The UI shows the move as "pending" until a `watch` delivery contains
   * event `seq`, and as "confirmed" from then on. Reject if the event was
   * not accepted; the UI then drops the pending move.
   *
   * Two rejections do not end the move, because only the stream can:
   * - code "undelivered": signed and saved, and the port sends it again.
   * - code "conflict": another move holds `seq`. The next delivery shows it.
   */
  submit(input: {
    readonly matchId: string
    readonly seq: number
    readonly seat: Seat
    readonly moveData: Hex
  }): Promise<void>
}

// ---------------------------------------------------------------------------
// Agent: the MCP endpoint used by the Create tab
// ---------------------------------------------------------------------------

export interface McpEndpoint {
  readonly url: string
}

export interface AgentPort {
  games(): Promise<ReadonlyArray<{ id: string; name: string; description: string }>>
  /** The MCP endpoint to show, or `null` when none is available. */
  endpoint(game?: GameKind): Promise<McpEndpoint | null>
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

export interface ArcadePort {
  readonly engine: EnginePort
  readonly lobbies: LobbiesPort
  readonly matches: MatchesPort
  readonly agent: AgentPort
}

// ---------------------------------------------------------------------------
// Runtime injection
// ---------------------------------------------------------------------------

let provided: ArcadePort | null = null
const waiting: Array<(port: ArcadePort) => void> = []

/** Inject the runtime. The first call wins; later calls throw. */
export const providePort = (port: ArcadePort): void => {
  if (provided !== null) throw new Error("ArcadePort was already provided.")
  provided = port
  for (const resolve of waiting.splice(0)) resolve(port)
}

/** Resolves once `providePort` has been called. Never rejects. */
export const whenPort = (): Promise<ArcadePort> =>
  provided !== null
    ? Promise.resolve(provided)
    : new Promise((resolve) => {
        waiting.push(resolve)
      })
