/** `step` must be deterministic: the same state, seat and data give the same answer on every device. */
export interface Rules<State, Data> {
  readonly initial: State
  step(state: State, seat: number, data: Data):
    | { readonly ok: true; readonly state: State }
    | { readonly ok: false; readonly reason: string }
}

/** One move. `turn` is its position in the log. `id` is unique to this move at this turn. */
export interface Move<Data, Proof = unknown> {
  readonly id: string
  readonly turn: number
  readonly seat: number
  readonly data: Data
  /** What `sign` returned. Absent without `sign`. */
  readonly proof?: Proof
}

export type Answer =
  /** The move extended the log. */
  | { readonly status: "appended" }
  /** This move already holds its turn. */
  | { readonly status: "duplicate" }
  /** Another move holds its turn. */
  | { readonly status: "conflict" }
  /** An earlier turn is still empty. */
  | { readonly status: "ahead" }
  /** The rules or the authority said no. This is final. */
  | { readonly status: "refused"; readonly reason?: string }

export type Fate<Event> =
  | { readonly kind: "open" }
  | { readonly kind: "confirmed" }
  | { readonly kind: "conflict"; readonly winner: Event }

/** Compares a log event with a move. The default compares IDs. */
export type Same<Data, Proof = unknown> = (event: Move<Data, Proof>, move: Move<Data, Proof>) => boolean

/** What the log says about one move. `same` is optional when both carry an `id`. */
export declare function fateOf<Event extends { readonly id: string }>(
  move: { readonly id: string; readonly turn: number }, log: ReadonlyArray<Event>
): Fate<Event>
export declare function fateOf<Event, Candidate extends { readonly turn: number }>(
  move: Candidate, log: ReadonlyArray<Event>, same: (event: Event, move: Candidate) => boolean
): Fate<Event>

export interface Authority<State, Data, Proof = unknown> {
  push(move: Move<Data, Proof>): Answer
  pull(): ReadonlyArray<Move<Data, Proof>>
  state(): State
}

/** Throws when `log` does not replay under `rules`. */
export declare function createAuthority<State, Data, Proof = unknown>(options: {
  readonly rules: Rules<State, Data>
  readonly log?: ReadonlyArray<Move<Data, Proof>>
  readonly same?: Same<Data, Proof>
}): Authority<State, Data, Proof>

/** A move that is not in the log and never will be. */
export type Outcome<Data, Proof = unknown> =
  /** `winner` holds the turn. `reason` is set when a rebased move was no longer legal. */
  | { readonly kind: "conflict"; readonly move: Move<Data, Proof>; readonly winner: Move<Data, Proof>; readonly reason?: string }
  /** The authority or the rules refused it. */
  | { readonly kind: "refused"; readonly move: Move<Data, Proof>; readonly reason: string }
  /** The player did not sign it. It never left the device. */
  | { readonly kind: "declined"; readonly move: Move<Data, Proof>; readonly reason: string }
  /** It followed a move that was not accepted, or another tab had already played. */
  | { readonly kind: "dropped"; readonly move: Move<Data, Proof>; readonly reason: string }

export interface View<State, Data, Proof = unknown> {
  /** The board to draw: `confirmed` plus every move still waiting. */
  readonly state: State
  /** The board every player agrees on. */
  readonly confirmed: State
  readonly moves: ReadonlyArray<Move<Data, Proof> & {
    /** `undelivered`: the last attempt failed. The same move is sent again until the log answers. */
    readonly status: "confirmed" | "signing" | "sending" | "undelivered"
  }>
  /** How many moves are waiting for the log. */
  readonly undecided: number
  readonly outcomes: ReadonlyArray<Outcome<Data, Proof>>
  /**
   * The last read. `behind`: the log came back shorter than what is already confirmed, so it is an
   * old copy, or the authority lost turns. If it stays, the authority restarted without its log.
   */
  readonly link: "connecting" | "online" | "behind" | "offline"
  /** Set when the log contradicted itself or the rules. The replica has stopped. */
  readonly broken: string | null
  /** False without storage, or when the last write failed: a reload would forget waiting moves. */
  readonly durable: boolean
}

export interface ReplicaOptions<State, Data, Proof = unknown> {
  readonly rules: Rules<State, Data>
  readonly seat: number
  /** Rejecting or never settling means "unknown". The replica asks again. */
  readonly transport: {
    pull(): Promise<ReadonlyArray<Move<Data, Proof>>>
    push(move: Move<Data, Proof>): Promise<Answer>
  }
  /** Synchronous, like localStorage. Use one key per match and seat. */
  readonly storage?: { read(): string | null; write(text: string): void }
  /** Ask the player to sign. Called once per move. Reject to decline. */
  readonly sign?: (move: Move<Data, Proof>, state: State) => Promise<Proof>
  /**
   * Called when another event took the move's turn. Return true to play the same data on the new
   * board. Use it only when moves do not depend on order. Cannot be combined with `sign`.
   */
  readonly rebase?: (data: Data, context: {
    readonly move: Move<Data, Proof>; readonly winner: Move<Data, Proof>; readonly state: State
  }) => boolean
  readonly same?: Same<Data, Proof>
  /** Milliseconds between reads. Default 1000. */
  readonly poll?: number
  /** Milliseconds before a request counts as failed. Default 10000. */
  readonly timeout?: number
  /** Longest wait between attempts after failures, in milliseconds. Default 30000. */
  readonly maxDelay?: number
  readonly newId?: () => string
  readonly random?: () => number
  /** Runs `run` once after `ms`. Returns a function that cancels it. */
  readonly schedule?: (run: () => void, ms: number) => () => void
}

export interface Replica<State, Data, Proof = unknown> {
  view(): View<State, Data, Proof>
  subscribe(listener: (view: View<State, Data, Proof>) => void): () => void
  /** The view changes before this returns. `ok: false` means nothing was played. */
  play(data: Data):
    | { readonly ok: true; readonly id: string }
    | { readonly ok: false; readonly reason: "closed" | "broken" | "signing" | "other-tab" | "illegal"; readonly message: string }
  /** Hand over a log that arrived by push, for example over a WebSocket. */
  receive(log: ReadonlyArray<Move<Data, Proof>>): void
  /** Send and read now, for example on the browser's `online` event. */
  sync(): Promise<void>
  /**
   * Take back the move that waits for its signature, for a wallet that never answers. It ends as `declined`, and a
   * signature that arrives later is not used. Returns `false` when no move waits.
   */
  cancel(): boolean
  /** The player has read the outcomes in the current view. */
  dismiss(): void
  start(): Promise<void>
  close(): void
}

export declare function createReplica<State, Data, Proof = unknown>(
  options: ReplicaOptions<State, Data, Proof>
): Replica<State, Data, Proof>
