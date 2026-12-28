/**
 * The store's public data: intents in, one view snapshot out.
 * Plain JSON-safe types with no framework imports. `src/ui/schemas.vibe` mirrors
 * them as Effect schemas and fails the type check if the two drift.
 */
import type { GameKind } from "../port.ts"

export type Route = "explore" | "create" | "play"
export type Theme = "system" | "light" | "dark"
export type Load = "idle" | "loading" | "ready" | "failed"

export type IntentKind =
  | "recover-seats"
  | "resume-seat"
  | "refund-seat"
  | "withdraw-credit"
  | "sync"
  | "navigate"
  | "cycle-theme"
  | "refresh-lobbies"
  | "request-create-zk"
  | "request-create"
  | "request-join"
  | "confirm-charge"
  | "retry-charge"
  | "cancel-charge"
  | "start-practice"
  | "play-computer"
  | "restart-practice"
  | "play-move"
  | "leave-table"
  | "load-endpoint"
  | "copy-endpoint"
  | "dismiss-notice"
  | "open-guest"
  | "visit-guest"
  | "join-guest"
  | "copy-invite"
  | "share-invite"
  | "remind-opponent"
  | "rematch"
  | "show-move"
  | "open-record"
  | "save-record"
  | "copy-record"

/**
 * A flat record: `kind` selects the intent, the other fields are its
 * arguments and are `null` when unused.
 *
 *   navigate        route
 *   request-create  game
 *   request-join    lobbyId
 *   start-practice  game
 *   play-computer   game (practice in which the computer holds seat 1)
 *   play-move       move (the single moveData byte, 0..255)
 *   open-guest      game, move (the seat to hold: 0 moves first)
 *   visit-guest     lobbyId (the free table's ID)
 *   show-move       move (how many moves to show, or -1 for the latest)
 *   open-record     lobbyId (the text of a replay link or a saved record file, or null to choose a file)
 */
export interface Intent {
  readonly kind: IntentKind
  readonly route: Route | null
  readonly game: GameKind | null
  readonly lobbyId: string | null
  readonly move: number | null
}

export const SYNC: Intent = { kind: "sync", route: null, game: null, lobbyId: null, move: null }

export interface CatalogView {
  readonly game: GameKind
  readonly name: string
  readonly rule: string
  /** `ready` once the engine returned and the UI decoded `initial()`. */
  readonly phase: Load
  readonly cells: ReadonlyArray<number>
  readonly total: number
  /** A Base lobby can host this game. */
  readonly paid: boolean
}

export interface LobbyView {
  readonly lobbyId: string
  readonly game: GameKind
  readonly gameName: string
  readonly host: string
  /** Formatted fee, for example "0.0002 ETH". `null` means no charge. */
  readonly fee: string | null
}

export interface LobbiesView {
  readonly phase: Load
  readonly items: ReadonlyArray<LobbyView>
  readonly error: string | null
}

export interface ConfirmView {
  readonly kind: "create-lobby" | "join-lobby"
  readonly gameName: string
  readonly phase: "quoting" | "ready" | "pending" | "failed"
  readonly fee: string | null
  readonly txHash: string | null
  readonly error: string | null
}

export interface MoveView {
  readonly seq: number
  readonly seat: number
  readonly label: string
  /** `local` is a practice move. Live moves are `pending` or `confirmed`. */
  readonly status: "local" | "pending" | "confirmed"
}

export interface TableView {
  readonly agentConfig: string | null
  readonly matchId: string | null
  /** `guest` is a free table or a replayed record. */
  readonly mode: "practice" | "live" | "guest"
  readonly game: GameKind
  readonly gameName: string
  /** The local player's seat in a live match. `null` in practice. */
  readonly seat: number | null
  /** The seat the computer plays in practice. `null` when the player moves for both seats, and in a live match. */
  readonly computer: number | null
  readonly phase: "loading" | "waiting" | "playing" | "finished" | "failed"
  readonly status: string
  readonly cells: ReadonlyArray<number>
  readonly remaining: number
  readonly total: number
  /** Move bytes to offer as controls right now. Empty when it is not the player's turn. */
  readonly options: ReadonlyArray<number>
  readonly moves: ReadonlyArray<MoveView>
  readonly result: number
  readonly error: string | null
  readonly guest: GuestView | null
  /** How many moves the board shows. `null` follows the latest one. */
  readonly shown: number | null
}

export interface GuestView {
  /**
   * `visitor` may still take the seat, `player` holds one, `watcher` only looks on,
   * and `record` replays a saved match without a host.
   */
  readonly role: "visitor" | "player" | "watcher" | "record"
  /** The invitation. The same link reopens the table and lets others watch. */
  readonly link: string
  readonly copied: boolean
  readonly canShare: boolean
  /** `offer` while the opponent is to move. `copied` once the message is on the clipboard for this move. */
  readonly remind: "none" | "offer" | "copied"
  readonly rematch: "none" | "offer" | "ready"
  /** The link that contains the whole match. Null before the first move. */
  readonly record: string | null
  /** The command that checks the saved match file. Null where the page cannot offer the script. */
  readonly check: string | null
  readonly recordCopied: boolean
}

export interface GuestTableView {
  readonly id: string
  readonly gameName: string
  readonly status: string
}

export interface EndpointView {
  readonly phase: Load
  readonly url: string | null
  readonly copied: boolean
  readonly error: string | null
}

export interface ArcadeView {
  /** Increases on every change. */
  readonly rev: number
  readonly route: Route
  readonly theme: Theme
  readonly walletTables: {
    readonly authored: ReadonlyArray<import("../port.ts").AuthoredSeat>
    readonly seats: ReadonlyArray<{matchId:string;game:GameKind;seat:number;refundable:boolean}>
    readonly phase: Load
    readonly credit: string | null
    readonly pending: ReadonlyArray<string>
  }
  readonly authored: ReadonlyArray<{ id: string; name: string; description: string }>
  readonly catalog: ReadonlyArray<CatalogView>
  readonly lobbies: LobbiesView
  readonly confirm: ConfirmView | null
  readonly table: TableView | null
  /** Free tables this device holds a seat at. */
  readonly guestTables: ReadonlyArray<GuestTableView>
  /** False in hosts without free tables. */
  readonly canInvite: boolean
  readonly endpoint: EndpointView
  readonly notice: string | null
}
