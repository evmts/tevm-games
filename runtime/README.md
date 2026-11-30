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

## Build and test

```sh
node runtime/build.mjs                          # cargo build, writes and checks runtime/wasmi.wasm
node runtime/build.mjs --check                  # checks an existing runtime/wasmi.wasm
cargo test --manifest-path runtime/Cargo.toml   # native tests of run()
node --test runtime/test.mjs                    # the same cases through wasmi.wasm and host.mjs
```

The build needs the Rust target `wasm32-unknown-unknown`. The first build writes
`runtime/Cargo.lock`. Commit it; later builds pass `--locked`. Commit `runtime/wasmi.wasm`
too: no host compiles Rust, and the Worker build copies it to `worker-dist/wasmi.wasm`.

## Game ABI, version 1

A game module has:

- no imports and no start function
- one memory of exactly 2 pages (initial 2, maximum 2), exported as `memory`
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
| 0 | `OP_INITIAL` | the initial state; `state`, `seat` and `data` are ignored |
| 1 | `OP_STEP` | the state after `seat` plays `data` on `state` |
| 2 | `OP_RESULT` | one byte, 0 to 3; `seat` and `data` are ignored |

| Error | Code | JS reason | Cause |
| --- | --- | --- | --- |
| `Module` | -1 | `module` | over 64KiB, malformed, forbidden feature, wrong memory or exports, `game_abi() != 1`, workspace outside memory |
| `Input` | -2 | `input` | `op > 2`, `seat > 255`, state over 4096 bytes, move over 1024 bytes |
| `Rejected` | -3 | `rejected` | `game_step` or `game_result` returned a negative value |
| `Trap` | -4 | `trap` | the game trapped or ran out of fuel |
| `Output` | -5 | `output` | length over 4096, result over 3, or a negative `game_initial` |

SP1 guest dependency:

```toml
tevm-game-runtime = { path = "../runtime" }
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
type RuntimeSource = WebAssembly.Module | Uint8Array | ArrayBuffer | URL | string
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
