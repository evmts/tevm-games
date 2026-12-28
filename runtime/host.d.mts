/** A URL of runtime/wasmi.wasm and the pin its bytes must match before they are compiled. */
export interface PinnedRuntime {
  readonly url: string | URL
  /** "sha384-" followed by the base64 SHA-384 of the built file. */
  readonly integrity: string
}

/** A compiled runtime module, the bytes of runtime/wasmi.wasm, or a pinned URL. */
export type RuntimeSource = WebAssembly.Module | Uint8Array | ArrayBuffer | PinnedRuntime

/**
 * - `module`: over 64KiB, malformed, uses a forbidden feature, or breaks the game ABI.
 * - `input`: `op`, `seat`, the state length or the move length is out of range.
 * - `rejected`: `game_step` or `game_result` returned a negative value.
 * - `trap`: the game trapped or ran out of fuel.
 * - `output`: the game returned a length above 4096, a result above 3, or a negative `game_initial`.
 */
export type RunFailure = "module" | "input" | "rejected" | "trap" | "output"

export type RunOutcome =
  | { readonly ok: true; readonly output: Uint8Array }
  | { readonly ok: false; readonly reason: RunFailure }

/** `op` is 0 initial, 1 step, 2 result. Throws only when the runtime itself fails. */
export type RunGame = (module: Uint8Array, op: number, state: Uint8Array, seat: number, data: Uint8Array) => RunOutcome

export declare const limits: { readonly module: 65536; readonly state: 4096; readonly move: 1024 }
export declare const ops: { readonly initial: 0; readonly step: 1; readonly result: 2 }
export declare function compileRuntime(source: RuntimeSource): Promise<WebAssembly.Module>
export declare function loadRuntime(source: RuntimeSource): Promise<RunGame>
