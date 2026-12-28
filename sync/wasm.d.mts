import type { RunGame } from "../runtime/host.mjs"
import type { Rules } from "./sync.mjs"

/** Hex in, hex out. `result` is 0 running, 1 seat 0 won, 2 seat 1 won, 3 draw. */
export declare function wasmRules(run: RunGame, module: Uint8Array):
  Rules<`0x${string}`, `0x${string}`> & { result(state: `0x${string}`): number }
