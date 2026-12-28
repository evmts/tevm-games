# Game runtime

One Rust crate, `tevm-game-runtime`, runs every game module. It embeds wasmi `=0.40.0`.
The browser, the Node agent and the Cloudflare Worker load it as `runtime/wasmi.wasm`.
The SP1 guest links it as a Rust library. All four call the same `run`, so all four derive
the same bytes from the same module, state and move.

```text
 game.wasm (Zig, <= 64KiB)
      |
      v
 tevm_game_runtime::run  (wasmi 0.40.0, no floats, 2 pages, 1M fuel, fresh instance)
      |
      +-- runtime/wasmi.wasm --> runtime/host.mjs --> GameRuntime (channel/Rules.vibe)
      |                            browser: src/engine.ts      callEngine
      |                            Node:    agent/runtime.mjs  nodeGameLayer
      |                            Worker:  worker/rules.ts    workerGameLayer
      +-- rlib ----------------> SP1 guest
```

## Check the shipped runtime

From the repository root with Node 22 or later, check the committed interpreter
and run its tests offline. No Rust build or dependency install is needed.

```sh
node runtime/build.mjs --check
node --test runtime/test.mjs
```

The check prints the byte count after verifying the imports and required
exports. To test the Rust implementation, run
`cargo test --locked --manifest-path runtime/Cargo.toml`. To rebuild, install
the Rust target `wasm32-unknown-unknown` and run `node runtime/build.mjs`.
That command uses the committed `runtime/Cargo.lock` with `--locked` and
replaces `runtime/wasmi.wasm` only after the new build passes the same import
and export checks. Review and commit intentional binary updates.

## Load a pinned URL

`loadRuntime` and `compileRuntime` accept a compiled module, local bytes or
`{ url, integrity }`. A bare URL or string fails with `IntegrityError`.
The pin is `sha384-` followed by the base64 SHA-384 digest of the trusted
interpreter bytes. In the browser, [the engine](../src/engine.ts) gets the
URL from Vite and the pin from `virtual:arcade-pins` at build time.

This offline example uses a data URL to exercise the fetch path. Run it from
the repository root. It prints `0x0d00`, the initial state of Takeaway.

```sh
node --input-type=module <<'JS'
import { readFile } from "node:fs/promises"
import { loadRuntime, ops } from "./runtime/host.mjs"
import { pinOf } from "./runtime/pinned.mjs"

const bytes = await readFile("runtime/wasmi.wasm")
const url = new URL("data:application/wasm;base64," + bytes.toString("base64"))
const run = await loadRuntime({ url, integrity: await pinOf(bytes) })
const games = JSON.parse(await readFile("generated/games.json", "utf8"))
const game = Buffer.from(games.takeaway.runtime.slice(2), "hex")
const empty = new Uint8Array()
const state = run(game, ops.initial, empty, 0, empty)
if (!state.ok) throw new Error(state.reason)
console.log("0x" + Buffer.from(state.output).toString("hex"))
JS
```

For a remote URL, supply the expected pin from the trusted build. On a
mismatch the loader retries once with `cache: "reload"`, then rejects a
second mismatch before compilation. Check that the bundle and interpreter
come from the same build. See [asset integrity](../docs/integrity.md).

## Game ABI, version 1

A game module has:

- no imports and no start function
- one memory of exactly 2 pages (initial 2, maximum 2), exported as `memory`
- at most one table, limited to 4096 elements
- exactly five more exports, all functions over `i32`, and no other export
- at most 65536 bytes
- no floating-point types or operators, no tail calls, no extended constant expressions

| Export | Returns |
| --- | --- |
| `game_abi()` | `1` |
| `game_buffer()` | pointer to a 5120-byte workspace inside memory |
| `game_initial()` | length of the initial state written at `buffer[0..]` |
| `game_step(stateLen, seat, moveLen)` | length of the next state written at `buffer[0..]` |
| `game_result(stateLen)` | `0` running, `1` seat 0 won, `2` seat 1 won, `3` draw |

The runtime writes the state at `buffer[0..stateLen]` and the move at
`buffer[4096..4096+moveLen]`. A state is at most 4096 bytes and a move at most 1024.
A negative return refuses the call. One `run` creates one instance, gives it 1,000,000
fuel for instantiation and every call, and discards it.

## Rust

```rust
pub fn run(module: &[u8], op: u32, state: &[u8], seat: u32, data: &[u8]) -> Result<Vec<u8>, Error>
pub fn inspect(module: &[u8]) -> Result<(), Error>   // the structural checks alone
pub enum Error { Module, Input, Rejected, Trap, Output }   // Error::code() is -1 to -5
```

| `op` | Constant | Output |
| --- | --- | --- |
| 0 | `OP_INITIAL` | the initial state |
| 1 | `OP_STEP` | the state after `seat` plays `data` on `state` |
| 2 | `OP_RESULT` | one byte, 0 to 3 |

All operations validate the seat and input lengths. Pass seat `0` and empty
byte arrays for unused inputs.

| Error | Code | JS reason | Cause |
| --- | --- | --- | --- |
| `Module` | -1 | `module` | over 64KiB, malformed, forbidden feature, wrong memory or exports, `game_abi() != 1`, workspace outside memory |
| `Input` | -2 | `input` | `op > 2`, `seat > 255`, state over 4096 bytes, move over 1024 bytes |
| `Rejected` | -3 | `rejected` | `game_step` or `game_result` returned a negative value |
| `Trap` | -4 | `trap` | the game trapped or ran out of fuel |
| `Output` | -5 | `output` | length over 4096, result over 3, or a negative `game_initial` |

Rust `run` and JavaScript `RunGame` check the inputs before the module. A call
with both an invalid input and an invalid module reports `Input`.

SP1 guest dependency in [prover/guest/Cargo.toml](../prover/guest/Cargo.toml):

```toml
tevm-game-runtime = { path = "../../runtime" }
```

## Outer WebAssembly ABI

`runtime/wasmi.wasm` has no imports. The host copies inputs into fixed arenas, so it never
calls an allocator and cannot write out of bounds if it respects the three sizes.

| Export | Meaning |
| --- | --- |
| `memory` | the runtime's memory |
| `runtime_abi()` | `1` |
| `runtime_module()` | pointer, 65536 bytes: the game module |
| `runtime_state()` | pointer, 4096 bytes: the state |
| `runtime_data()` | pointer, 1024 bytes: the move |
| `runtime_output()` | pointer, 4096 bytes: the output of the last successful run |
| `runtime_run(moduleLen, op, stateLen, seat, dataLen)` | output length, or a negative `Error` code |

`runtime/host.mjs` implements this once for every JavaScript host:

```ts
interface PinnedRuntime { readonly url: string | URL; readonly integrity: string }
type RuntimeSource = WebAssembly.Module | Uint8Array | ArrayBuffer | PinnedRuntime
type RunOutcome = { ok: true; output: Uint8Array } | { ok: false; reason: "module" | "input" | "rejected" | "trap" | "output" }
type RunGame = (module: Uint8Array, op: number, state: Uint8Array, seat: number, data: Uint8Array) => RunOutcome

loadRuntime(source: RuntimeSource): Promise<RunGame>
compileRuntime(source: RuntimeSource): Promise<WebAssembly.Module>
limits = { module: 65536, state: 4096, move: 1024 }
ops = { initial: 0, step: 1, result: 2 }
```

`RunGame` is synchronous. It throws only when the interpreter itself fails.

## Effect service

`channel/Rules.vibe` exports:

```ts
interface Rules { readonly runtime: Hex }        // the game module as hex
type GameMethod = "initial" | "step" | "result"

class InvalidGameCall { _tag: "InvalidGameCall"; method: string; reason: string }
class RuntimeUnavailable { _tag: "RuntimeUnavailable"; reason: string }

// Context key "tevm-games/GameRuntime"
service GameRuntime {
  run(module: Uint8Array, op: number, state: Uint8Array, seat: number, move: Uint8Array):
    Effect<Uint8Array, InvalidGameCall>
}

runtimeLayer(source: RuntimeSource): Layer<GameRuntime, RuntimeUnavailable>

stateAfter(game: Rules, move?: { state: Hex; seat: number; data: Hex }): Effect<Hex, InvalidGameCall, GameRuntime>
resultOf(game: Rules, state: Hex): Effect<number, InvalidGameCall, GameRuntime>
```

`stateAfter` and `resultOf` need `GameRuntime` only. They no longer need `AbiCodec` or
`CallEngine`, and `callRules` and `Rules.abi` are gone.

`InvalidGameCall.reason`:

| Reason | From | Meaning |
| --- | --- | --- |
| `revert` | `stateAfter` with a move | the transition is invalid: the game refused it, trapped, ran out of fuel, returned a bad length, or the state or move is malformed or too long |
| `module` | all | the game module is invalid |
| `unavailable` | all | the interpreter itself failed |
| `input`, `rejected`, `trap`, `output` | `stateAfter` without a move, `resultOf`, `GameRuntime.run` | as in the error table above |

Layers per host:

| Host | Import | Provides |
| --- | --- | --- |
| Browser | `callEngine` from `src/engine.ts` (also `engine`, `ruleRuntime`, `gameRules`) | `GameRuntime`; `ruleRuntime` adds `AbiCodec` |
| Node | `nodeGameLayer` from `agent/runtime.mjs` | `GameRuntime` |
| Worker | `workerGameLayer` from `worker/rules.ts` | `GameRuntime` |
| Tests | `runtimeLayer(await readFile("runtime/wasmi.wasm"))` | `GameRuntime` |

The Worker build keeps `./wasmi.wasm` external and copies the pinned interpreter to `worker-dist/wasmi.wasm`. Cloudflare supplies the compiled WebAssembly module to the Worker.
