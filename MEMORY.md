# Tevm Games Memory and Security-Boundary Audit (`MEMORY.md`)

This document audits every place in Tevm Games where memory is written, a number is cast, a foreign function is called, a signature is checked or money moves. Each audited function has a row in the registry below, and [`scripts/check-memory-audit.py`](scripts/check-memory-audit.py) fails CI when a row is missing, stale or wrong.

The games allocate nothing. A game is a freestanding WebAssembly module with one 5120-byte static buffer and exactly two pages of memory that cannot grow. It cannot run out of heap because it has none. What a hostile game can exhaust is the interpreter's budget: fuel, memory, table elements and call stack. Those limits live in [`runtime/src/lib.rs`](runtime/src/lib.rs) and are attacked by [`test/fuzz-hostile.mjs`](test/fuzz-hostile.mjs).

## Summary

The linter recomputes every number in this table and fails when one differs.

| Metric | Count |
| --- | ---: |
| Source files scanned | **23** |
| Audited `(file, scope)` entries | **112** |
| Operations tracked | **422** |
| Entries with `[FV]` | **35** |
| Entries with `[FUZZ]` | **49** |
| Entries with `[TEST]` | **110** |
| Entries with `[ARG]` | **112** |

Defects this audit found in shipped code: **0**. It found one test-harness race and one stale documented count, both fixed in the same change (see [Findings](#findings)).

## The four proof tiers

Every registry row names its evidence, strongest first.

1. **`[FV]` Formal verification.** A Lean 4 theorem in [`verify/lean/TevmGamesVerify/`](verify/lean/TevmGamesVerify) or an SMT-LIB2 proof in [`verify/smt/proofs/`](verify/smt/proofs). The Lean build has no `sorry`, and [`Audit.lean`](verify/lean/TevmGamesVerify/Audit.lean) fails it if a theorem uses an axiom outside Lean's standard three. Each SMT proof pins the source text of the functions it models in [`verify/smt/model_pins.json`](verify/smt/model_pins.json), so an edit to a modeled function fails CI until the model is reviewed.
2. **`[FUZZ]` Fuzzing and exhaustive execution.** Seeded generators, differential oracles and exhaustive enumeration: [`test/differential.mjs`](test/differential.mjs) (Zig module, Lean reference and wasmi must agree), [`test/fuzz-hostile.mjs`](test/fuzz-hostile.mjs) (resource limits, and wasmi against V8 on generated modules), [`test/fuzz.mjs`](test/fuzz.mjs) (playouts and malformed inputs), [`test/zig/`](test/zig) (every input the rules can tell apart, natively with safety checks on) and the Foundry invariant and fuzz tests.
3. **`[TEST]` Deterministic tests.** Unit and integration tests that exercise the function.
4. **`[ARG]` Safety argument.** One or two sentences saying why the operations are safe. Every row has one.

A row must carry `[ARG]` and at least one of the first three tiers.

## What the scan counts

| Language | Files | Operations |
| --- | --- | --- |
| Zig | `games/*.zig`, `renderer/*.zig`, `prover/guest/crypto.zig` | `heap`, `free`, `static`, `intCast`, `truncate`, `bitCast`, `ptrCast`, `intFromPtr`, `memcpy`, `slice`, `write`, `export`, `extern` |
| Rust | `runtime/src/*.rs`, `prover/guest/src/*.rs`, `prover/host/src/*.rs` | `unsafe`, `static-mut`, `no-mangle`, `raw`, `heap`, `cast`, `unwrap` |
| Solidity | `contracts/src/*.sol` | `assign`, `transfer`, `assembly`, `ext-call`, `keccak`, `emit`, `revert` |
| Channel and host | `channel/*.vibe`, `runtime/host.mjs`, `runtime/pinned.mjs` | `memory-write`, `memory-read`, `wasm`, `verify`, `fetch`, `throw` |

Comments, string literals, Zig `test` blocks and Rust `#[cfg(test)]` modules are not scanned. A scope is the innermost enclosing function, `Outer.inner` when nested, or `<top>` outside any function. The `Ops` cell of a row is the exact count of each operation in that scope. Adding one cast, one write or one external call to an audited function changes the count and fails the linter.

The rule files `games/abi.zig`, `games/lines.zig`, `games/takeaway.zig` and `games/volley.zig` must contain no `heap` or `free` operation at all.

## Trust boundaries

```text
 player wallet                hub / relay                 Base
      |                            |                         |
      |  signed Move (EIP-712)     |                         |
      |--------------------------->|  channel/Channel.vibe   |
      |                            |  accept: head, turn,    |
      |                            |  signer, WASM replay    |
      |                            |                         |
      |        runtime/host.mjs    |                         |
      |        copies bytes in --> runtime/src/lib.rs        |
      |                            |  wasmi: fuel 1,000,000  |
      |                            |  memory 2 pages, fixed  |
      |                            |  +--------------------+ |
      |                            |  | games/*.zig        | |
      |                            |  | 5120-byte buffer   | |
      |                            |  +--------------------+ |
      |                            |                         |
      |                            |  settle(claim, proof)   |
      |                            |------------------------>| contracts/src/GameLobby.sol
      |                            |                         | escrow, refunds, credits
```

| Boundary | Guard | Strongest evidence |
| --- | --- | --- |
| Host bytes into a game | `bounded` accepts a length only in `0..=4096` (state) or `0..=1024` (move) | `abi_bounded_accepts_exactly_the_range`, `abi_slices_inside_workspace` |
| Game writes into interpreter memory | workspace address at most `131072 - 5120`, memory fixed at two pages | `runtime_workspace_inside_memory`, hostile-module fuzz |
| Game CPU time | fuel budget of 1,000,000 per call | fuel threshold test in `test/fuzz-hostile.mjs` |
| Interpreter answer into JavaScript | status in `-5..=4096`, output copied with `slice` | `runtime_status_decoding_in_range`, `runtime_output_length_is_not_an_error_code` |
| A move into the signed log | head, turn, signer and WASM replay all match | `TevmGames.Channel.accept_inv`, `head_binds_log` |
| A saved log onto the screen | every event replayed and re-verified | `TevmGames.Channel.replay_after_terminal`, `test/journal.test.mjs` |
| Fees into and out of escrow | `balance = escrowed + totalCredits` on every path | `TevmGames.Lobby.*_inv`, `lobby_*_conservation`, Foundry invariants |
| Settle or refund | one deadline, one status, one outcome | `lobby_settle_and_expiry_refund_exclusive`, `lobby_status_lifecycle` |

## Findings

| Finding | Kind | Fix |
| --- | --- | --- |
| `test/operator.test.mjs` read a transaction receipt once, straight after `eth_sendTransaction`. Anvil 1.10.1 can answer before the block is readable, so the test failed on a null receipt. | Test-harness race | The test now polls for the receipt. |
| `README.md` and `AGENTS.md` said the Foundry suite has 89 tests. `forge test --root contracts` runs 87. | Stale documented count | Both files quote the measured count. |

The Lean reference and the differential fuzzer cover Takeaway and Lines, not Volley. Volley has four SMT theorems and a native run against a bit-mask model instead.

The proofs, the differential fuzzer, the hostile-module fuzzer and the native Zig runs found no defect in `games/`, `runtime/`, `channel/` or `contracts/src/`.

## Registry

<!-- MEMORY_AUDIT_REGISTRY_START -->

### 1. Game ABI and rules (`games/`)

Compiled to the modules in `generated/games.json`. No allocator, one static buffer, two fixed pages of memory.

| File | Scope | Ops | Proofs | Safety Argument |
| --- | --- | --- | --- | --- |
| `games/abi.zig` | `<top>` | `static:1` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`, `verify/smt/proofs/abi_slices_inside_workspace.smt2`; [FUZZ] `test/fuzz-hostile.mjs`, `test/differential.mjs`; [TEST] `test/games.test.mjs`; [ARG] | The 5120-byte static `buffer` is the only memory a game owns. A freestanding game has no allocator, its memory is fixed at two pages, and every call runs in a fresh instance, so the buffer starts zeroed and nothing outlives a call. |
| `games/abi.zig` | `Game.address` | `intCast:1, intFromPtr:1` | [FV] `verify/smt/proofs/runtime_workspace_inside_memory.smt2`; [FUZZ] `test/fuzz-hostile.mjs`; [TEST] `test/games.test.mjs`; [ARG] | On wasm32 the buffer address is below 131072, so the cast to `i32` is exact. `checkGame` at build time and `run` at call time both refuse an address above 131072 - 5120. |
| `games/abi.zig` | `Game.initial` | `slice:1` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`; [FUZZ] `test/differential.mjs`; [TEST] `test/games.test.mjs`; [ARG] | `buffer[0..state_max]` is a constant slice of the 5120-byte buffer. `written` reports a length above 4096 as `BadState`. |
| `games/abi.zig` | `Game.result` | `slice:1` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`, `verify/smt/proofs/abi_bounded_accepts_exactly_the_range.smt2`; [FUZZ] `test/differential.mjs`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | `buffer[0..used]` is taken only after `bounded` proved `0 <= used <= 4096`. A code above 3 is reported as `BadState`. |
| `games/abi.zig` | `Game.step` | `slice:3` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`, `verify/smt/proofs/abi_slices_inside_workspace.smt2`; [FUZZ] `test/differential.mjs`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | `used <= 4096` and `sent <= 1024` come from `bounded`, so the state slice ends before the move slice starts and the move slice ends at byte 5120 at most. |
| `games/abi.zig` | `bounded` | `intCast:1` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`, `verify/smt/proofs/abi_bounded_accepts_exactly_the_range.smt2`; [FUZZ] `test/differential.mjs`; [ARG] | The cast runs only after `len < 0` returned null, so the `i32` is non-negative and the `usize` holds the same value. The differential corpus sends -1, INT_MIN, INT_MAX, 4097 and 1025. |
| `games/abi.zig` | `written` | `intCast:1` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`, `verify/smt/proofs/abi_written_status_sign.smt2`; [FUZZ] `test/fuzz-hostile.mjs`, `test/differential.mjs`; [ARG] | The cast runs only when `len <= 4096`, which fits an `i32`. A longer state returns -2 instead of a length. |
| `games/lines.zig` | `<top>` | `export:5` | [FUZZ] `test/differential.mjs`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | The five exports are the whole surface of the module. `checkGame` and `inspect` refuse a module with any other export, any import or a start function. |
| `games/takeaway.zig` | `<top>` | `export:5` | [FUZZ] `test/differential.mjs`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | The five exports are the whole surface of the module. `checkGame` and `inspect` refuse a module with any other export, any import or a start function. |
| `games/lines.zig` | `initial` | `slice:1, write:1` | [FV] `verify/lean/TevmGamesVerify/Lines.lean`; [FUZZ] `test/zig/lines_exhaustive.zig`, `test/differential.mjs`; [TEST] `test/games.test.mjs`; [ARG] | Writes nine zero bytes into `workspace[0..9]`, a constant range of the 4096-byte state region. |
| `games/lines.zig` | `step` | `intCast:2, slice:1, write:1` | [FV] `verify/lean/TevmGamesVerify/Lines.lean`, `verify/smt/proofs/lines_step_preserves_wellformed.smt2`, `verify/smt/proofs/lines_mark_cast_in_range.smt2`; [FUZZ] `test/zig/lines_exhaustive.zig`, `test/differential.mjs`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | `filledCells` fixes the slice at nine bytes before any cell is read. `@intCast(seat)` and `@intCast(seat + 1)` run after `seat` is proved 0 or 1, and `board[cell]` is written after `cell < 9`. Every refusal returns before the single write. |
| `games/takeaway.zig` | `initial` | `write:2` | [FV] `verify/lean/TevmGamesVerify/Takeaway.lean`; [FUZZ] `test/zig/takeaway_exhaustive.zig`, `test/differential.mjs`; [TEST] `test/games.test.mjs`; [ARG] | Writes `[13, 0]` to bytes 0 and 1 of the 4096-byte state region. Both indices are constants. |
| `games/takeaway.zig` | `step` | `slice:1, write:2` | [FV] `verify/lean/TevmGamesVerify/Takeaway.lean`, `verify/smt/proofs/takeaway_step_u8_no_wrap.smt2`; [FUZZ] `test/zig/takeaway_exhaustive.zig`, `test/differential.mjs`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | `decode` requires exactly two bytes, a pile of at most 13 and a seat of 0 or 1. `remaining - take` and `1 - next_seat` cannot wrap because `take <= remaining` and `next_seat <= 1` are checked first. Both writes happen after every check. |
| `games/volley.zig` | `<top>` | `export:5` | [FUZZ] `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | The five exports are the whole surface of the module. `checkGame` and `inspect` refuse a module with any other export, any import or a start function. |
| `games/volley.zig` | `add` | `intCast:1, write:2` | [FUZZ] `test/zig/volley_model.zig`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | Runs only while compiling. It fills the 28 lines of four, and `@compileError` stops the build unless exactly 28 were found. The largest index is 24, so the cast to `u8` is exact, and a write past the array is a compile error. |
| `games/volley.zig` | `filledCells` | `slice:1` | [FV] `verify/smt/proofs/volley_step_keeps_cells_and_row_wellformed.smt2`, `verify/smt/proofs/volley_step_keeps_counts_wellformed.smt2`; [FUZZ] `test/zig/volley_model.zig`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | The length must be 26 before `state[0..25]` or `state[25]` is read. A row byte above 5 returns before `rowOpen` uses it as an index. |
| `games/volley.zig` | `initial` | `slice:1, write:2` | [FUZZ] `test/zig/volley_model.zig`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | Writes 25 zero cells and the row byte at index 25 of the 4096-byte state region. Every index is a constant or bounded by the constant slice. |
| `games/volley.zig` | `rowOpen` | `slice:2` | [FV] `verify/smt/proofs/volley_step_keeps_cells_and_row_wellformed.smt2`, `verify/smt/proofs/volley_no_player_is_ever_stuck.smt2`; [FUZZ] `test/zig/volley_model.zig`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | Both callers pass a row of at most 4: `filledCells` has refused bytes above 5 and skipped 5, and `step` passes a remainder of 5. The slice ends at byte 25 at most, inside the 26 bytes `filledCells` required. |
| `games/volley.zig` | `step` | `intCast:3, slice:1, write:2` | [FV] `verify/smt/proofs/volley_step_keeps_cells_and_row_wellformed.smt2`, `verify/smt/proofs/volley_step_keeps_counts_wellformed.smt2`, `verify/smt/proofs/volley_only_the_mover_can_own_a_line.smt2`; [FUZZ] `test/zig/volley_model.zig`, `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | `filledCells` fixes the length at 26 first. `@intCast(seat)` and `@intCast(seat + 1)` run after `seat` is proved 0 or 1, `@intCast(next)` holds a remainder of 5, and `state[cell]` is written after `cell < 25`. Every refusal returns before the first write. |
| `games/view.zig` | `View.step` | `slice:3, write:1` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`; [TEST] `test/presentation.test.mjs`, `test/browser/view.mjs`; [ARG] | `abi.bounded` guarantees `state_len <= 4096` before the copy into the 4096-byte `canonical` buffer. A view is presentation only: no host hashes, signs or proves what it returns. |
| `games/view.zig` | `put` | `slice:2, write:1` | [TEST] `test/presentation.test.mjs`, `test/browser/view.mjs`; [ARG] | A record is written only while `count < 128`, so it ends at byte 1024 at most, inside the 4096-byte workspace. The 129th shape sets `overflow`, which `step` reports as `BadState`. |
| `games/takeaway-view.zig` | `<top>` | `export:5` | [TEST] `test/presentation.test.mjs`, `test/browser/view.mjs`; [ARG] | A view exports the same five functions as a game and is checked by the same `checkGame` before `attach-view.mjs` stores it. |
| `games/takeaway-view.zig` | `draw` | `intCast:1` | [TEST] `test/presentation.test.mjs`, `test/browser/view.mjs`; [ARG] | `@intCast(state[1])` to `u1` runs after `state[1] > 1` returned `BadState`. |

### 2. Interpreter boundary (`runtime/`)

The pinned wasmi build and its JavaScript host. This is where a hostile game module meets fuel, memory and table limits.

| File | Scope | Ops | Proofs | Safety Argument |
| --- | --- | --- | --- | --- |
| `runtime/src/lib.rs` | `<top>` | `no-mangle:6, static-mut:4` | [FV] `verify/smt/proofs/runtime_output_length_is_not_an_error_code.smt2`; [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Four static arenas (65536, 4096, 1024 and 4096 bytes) and six exports are the whole outer ABI. The module is single-threaded WebAssembly, so nothing else touches an arena during a call. |
| `runtime/src/lib.rs` | `inspect` | `cast:3` | [FV] `verify/smt/proofs/runtime_leb128_u32_exact.smt2`; [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Three `u32 as usize` widenings. Every read goes through `Reader::take`, which uses `checked_add` and `get`, so a truncated or lying section length is a `Module` error, never a panic. |
| `runtime/src/lib.rs` | `run` | `cast:6, heap:2` | [FV] `verify/smt/proofs/runtime_workspace_inside_memory.smt2`, `verify/smt/proofs/runtime_output_length_is_not_an_error_code.smt2`; [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`, `test/differential.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Lengths are at most 4096 and 1024 before they are cast to `i32`. A workspace address is refused unless address + 5120 <= 131072. The two heap values are the one-byte result and an output `Vec` of at most 4096 bytes. Fuel (1,000,000), one two-page memory and 4096 table elements bound everything a game can use. |
| `runtime/src/lib.rs` | `runtime_data` | `raw:1, unsafe:1` | [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Returns the address of the static move arena. `addr_of_mut!` takes the address without creating a reference, so no aliasing rule is at stake. |
| `runtime/src/lib.rs` | `runtime_module` | `raw:1, unsafe:1` | [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Returns the address of the static module arena. `addr_of_mut!` takes the address without creating a reference, so no aliasing rule is at stake. |
| `runtime/src/lib.rs` | `runtime_output` | `raw:1, unsafe:1` | [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Returns the address of the static output arena. `addr_of_mut!` takes the address without creating a reference, so no aliasing rule is at stake. |
| `runtime/src/lib.rs` | `runtime_state` | `raw:1, unsafe:1` | [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Returns the address of the static state arena. `addr_of_mut!` takes the address without creating a reference, so no aliasing rule is at stake. |
| `runtime/src/lib.rs` | `runtime_run` | `cast:4, raw:4, unsafe:2` | [FV] `verify/smt/proofs/runtime_output_length_is_not_an_error_code.smt2`, `verify/smt/proofs/runtime_status_decoding_in_range.smt2`; [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | The three lengths are checked against the arena sizes before `from_raw_parts` builds the input slices, which are only read during the call. The output copy is at most 4096 bytes into the 4096-byte output arena, and its source is an owned `Vec`, so the two cannot overlap. |
| `runtime/host.mjs` | `compileRuntime` | `throw:1, wasm:2` | [TEST] `test/integrity.test.mjs`, `runtime/test.mjs`; [ARG] | Compiles bytes the caller already holds, or bytes `fetchPinned` verified against a SHA-384 pin. There is no unpinned URL form. |
| `runtime/host.mjs` | `loadRuntime` | `memory-read:1, memory-write:3, throw:2` | [FV] `verify/smt/proofs/runtime_status_decoding_in_range.smt2`, `verify/smt/proofs/runtime_output_length_is_not_an_error_code.smt2`; [FUZZ] `test/fuzz.mjs`, `test/fuzz-hostile.mjs`, `test/differential.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Module, state and move are length-checked (65536, 4096, 1024) before they are copied into the three arenas of exactly those sizes. The output leaves through `slice`, a copy, so no view of interpreter memory escapes. A thrown trap discards the instance. |
| `runtime/host.mjs` | `open` | `throw:3, wasm:1` | [FUZZ] `test/fuzz-hostile.mjs`; [TEST] `runtime/test.mjs`; [ARG] | Instantiates with no imports and refuses a runtime without `memory`, without any of the six functions, or with another ABI version. |
| `runtime/pinned.mjs` | `fetchPinned` | `throw:3` | [TEST] `test/integrity.test.mjs`; [ARG] | Returns bytes only when their SHA-384 equals the pin recorded at build time. A mismatch is retried once past the HTTP cache, then thrown. Unverified bytes are never returned. |
| `runtime/pinned.mjs` | `pinOf` | `throw:1, verify:1` | [TEST] `test/integrity.test.mjs`; [ARG] | Hashes with Web Crypto SHA-384 and throws when Web Crypto is missing, so an insecure origin cannot skip the check. |

### 3. State channel (`channel/`)

The off-chain protocol: who may extend the signed log, and what a saved log must prove before it is shown.

| File | Scope | Ops | Proofs | Safety Argument |
| --- | --- | --- | --- | --- |
| `channel/Channel.vibe` | `accept` | `throw:4, verify:2` | [FV] `verify/lean/TevmGamesVerify/Channel.lean`, `verify/smt/proofs/channel_turn_counter_fits.smt2`; [FUZZ] `test/fuzz.mjs`; [TEST] `test/channel.test.mjs`, `test/journal.test.mjs`; [ARG] | A move is accepted only when it extends the current head and turn, its EIP-712 signature recovers the seat address under this chain and lobby, and the Zig WASM replay gives the claimed state hash and result. The new head is the hash of the signed message. |
| `channel/Channel.vibe` | `openChannel` | `throw:1, verify:1` | [FV] `verify/lean/TevmGamesVerify/Channel.lean`; [TEST] `test/channel.test.mjs`, `test/journal.test.mjs`; [ARG] | Refuses rules whose Keccak-256 differs from the hash the Base opening pinned, so a channel only ever runs the published module. |
| `channel/Channel.vibe` | `propose` | `throw:1, verify:1` | [FV] `verify/lean/TevmGamesVerify/Channel.lean`; [FUZZ] `test/fuzz.mjs`; [TEST] `test/channel.test.mjs`, `test/journal.test.mjs`; [ARG] | Refuses a closed channel and an unknown seat before the rules run. The state hash and the result come from the runtime, never from the caller. |
| `channel/Journal.vibe` | `replayArchiveFrame` | `throw:2` | [FV] `verify/lean/TevmGamesVerify/Channel.lean`, `verify/smt/proofs/channel_turn_counter_fits.smt2`; [TEST] `test/journal.test.mjs`; [ARG] | A saved match is bound to its match id, Base chain id 8453, lobby and game id, holds at most 16384 events, and every event must be the next sequence number, signed by its seat and accepted by `accept`. Nothing is shown from a log that fails. |
| `channel/Rules.vibe` | `bytesOf` | `memory-read:1` | [FUZZ] `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | Parses only strings that match `^0x([0-9a-fA-F]{2})*$`, so each two-character slice is exactly one byte. |
| `channel/Rules.vibe` | `call` | `throw:2` | [FUZZ] `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | Malformed module hex is a `module` failure and malformed state or move hex an `input` failure, both before the interpreter runs. |
| `channel/Rules.vibe` | `resultOf` | `throw:1` | [FV] `verify/lean/TevmGamesVerify/Abi.lean`, `verify/smt/proofs/lobby_claim_accepts_exactly_terminal_codes.smt2`; [FUZZ] `test/fuzz.mjs`; [TEST] `test/games.test.mjs`; [ARG] | A result must be exactly one byte in 0..3. Anything else is an `output` failure, so no caller sees a code the lobby could not settle. |

### 4. Base contracts (`contracts/src/`)

Escrow, refunds, settlement and publication. `assign` counts every assignment, so a new storage write changes the signature.

| File | Scope | Ops | Proofs | Safety Argument |
| --- | --- | --- | --- | --- |
| `contracts/src/GameLobby.sol` | `<top>` | `assign:6, keccak:2` | [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Five constants and the initial value of the reentrancy lock. The two type hashes separate opening digests from settlement digests. |
| `contracts/src/GameLobby.sol` | `_authorize` | `assign:1, ext-call:1, revert:3` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`, `contracts/test/GatewaySettlementVerifier.t.sol`; [ARG] | Only the immutable hub settles. TrustMeBro allows no proof bytes. Zk calls the verifier pinned on the game at creation with the game's own opening hash, and a false or reverting verifier reverts the settlement. |
| `contracts/src/GameLobby.sol` | `_checkClaim` | `keccak:1, revert:3` | [FV] `verify/smt/proofs/lobby_claim_accepts_exactly_terminal_codes.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Refuses an empty stream, a final state that does not hash to the claim, and any result other than 1, 2 or 3. |
| `contracts/src/GameLobby.sol` | `_credit` | `assign:2` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_settle_conservation.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Adds the same amount to one account and to `totalCredits` with checked arithmetic, so the sum of credits always equals the total. |
| `contracts/src/GameLobby.sol` | `_finalize` | `assign:4, emit:1` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_settle_conservation.smt2`, `verify/smt/proofs/lobby_status_lifecycle.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Marks the game Settled before any money moves, records the claim, and moves exactly both fees from escrow to the payout recipient's credit. |
| `contracts/src/GameLobby.sol` | `_openingHash` | `assign:2, keccak:3` | [TEST] `contracts/test/GameLobby.t.sol`, `test/multiplayer.test.mjs`; [ARG] | Binds chain id, this contract, game id, rules address, module hash, initial state, settings, mode, verifier, fee, hub, both seats and both timestamps. `abi.encode` pads every field, so two different openings cannot share an encoding. |
| `contracts/src/GameLobby.sol` | `_publication` | `assign:2, ext-call:2, keccak:1, revert:4` | [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`, `contracts/test/WasmGame.t.sol`; [ARG] | Reads the module inside `try`, hashes the bytes itself and never trusts `moduleHash()`. An empty, oversized (above 65536 bytes) or reverting publication, or a zero initial state hash, is refused. |
| `contracts/src/GameLobby.sol` | `_settlementDigest` | `keccak:1` | [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Hashes the settlement type hash, the opening hash, the mode and every claim field with `abi.encode`, so a digest names one claim on one game. |
| `contracts/src/GameLobby.sol` | `_verifierFor` | `assign:1, ext-call:1, revert:3` | [TEST] `contracts/test/GameLobby.t.sol`, `contracts/test/GatewaySettlementVerifier.t.sol`; [ARG] | Zk mode needs a verifier that has code and reports `configured()`. A reverting verifier counts as unconfigured. `join` asks again, so a frozen proof route stops the second seat from paying. |
| `contracts/src/GameLobby.sol` | `_withdrawTo` | `assign:6, emit:1, revert:3, transfer:1` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_withdraw_conservation.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Checks, effects, then the call: the credit is zeroed and `totalCredits` reduced before ETH leaves, under a lock that reverts on re-entry. A failed transfer reverts the whole withdrawal. |
| `contracts/src/GameLobby.sol` | `constructor` | `assign:8, revert:6` | [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Base mainnet or Base Sepolia only. Hub, payout recipient and deployer are three different addresses, both windows are non-zero and the Zk fee exceeds the TrustMeBro fee. Every value is immutable. |
| `contracts/src/GameLobby.sol` | `create` | `assign:12, emit:1, revert:3` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_escrow_deposit_conservation.smt2`, `verify/smt/proofs/lobby_deadline_checked_add_opens_window.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Takes exactly the quoted fee, pins the module hash it computed itself, and adds the fee to `escrowed` in the same transaction that receives it. |
| `contracts/src/GameLobby.sol` | `join` | `assign:8, emit:1, revert:4` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_escrow_deposit_conservation.smt2`, `verify/smt/proofs/lobby_join_seat_index.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Succeeds once per game: it requires status Open and sets Active. The joiner pays exactly the creator's fee, cannot be the seated player, and the opening hash is computed after both seats and both timestamps are stored. |
| `contracts/src/GameLobby.sol` | `onBase` | `revert:1` | [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | A fork with another chain id cannot create, join or settle, so an opening hash is never produced for the wrong chain. |
| `contracts/src/GameLobby.sol` | `refundExpired` | `assign:3, emit:1, revert:2` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_refund_expired_conservation.smt2`, `verify/smt/proofs/lobby_settle_and_expiry_refund_exclusive.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Runs only on an Active game strictly after its deadline, marks it Refunded first, and credits each seat exactly its own fee. `settle` is closed at every timestamp this is open. |
| `contracts/src/GameLobby.sol` | `refundUnfilled` | `assign:4, emit:1, revert:2` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_refund_unfilled_conservation.smt2`, `verify/smt/proofs/lobby_join_and_stranger_refund_exclusive.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | Runs only on an Open game, marks it Refunded first, and credits the one fee to the seat that paid it. A stranger can trigger it only after the join deadline. |
| `contracts/src/GameLobby.sol` | `settle` | `assign:2, revert:2` | [FV] `verify/lean/TevmGamesVerify/Lobby.lean`, `verify/smt/proofs/lobby_settle_conservation.smt2`, `verify/smt/proofs/lobby_status_lifecycle.smt2`; [FUZZ] `contracts/test/GameLobbyInvariant.t.sol`; [TEST] `contracts/test/GameLobby.t.sol`, `test/multiplayer.test.mjs`; [ARG] | Runs only on an Active game up to its deadline. The claim is checked, the digest is bound to the stored opening hash and mode, and authorization happens before `_finalize` changes any state. |
| `contracts/src/GameLobby.sol` | `settlementDigest` | `assign:1, revert:1` | [TEST] `contracts/test/GameLobby.t.sol`; [ARG] | A view. It reverts for a game that never opened, so a digest always carries a real opening hash. |
| `contracts/src/GatewaySettlementVerifier.sol` | `configured` | `ext-call:1` | [TEST] `contracts/test/GatewaySettlementVerifier.t.sol`; [ARG] | A missing, frozen or codeless SP1 route reports unconfigured. The gateway call is wrapped in `try`, so a reverting gateway cannot break the lobby's check. |
| `contracts/src/GatewaySettlementVerifier.sol` | `constructor` | `assign:1` | [TEST] `contracts/test/GatewaySettlementVerifier.t.sol`; [ARG] | Stores the 4-byte route selector as an immutable. Nothing can change the proof route after deployment. |
| `contracts/src/GatewaySettlementVerifier.sol` | `verify` | `revert:1` | [TEST] `contracts/test/GatewaySettlementVerifier.t.sol`, `contracts/proof-test/Groth16Settlement.t.sol`; [ARG] | A proof must start with the pinned 4-byte route selector before the SP1 gateway sees it. |
| `contracts/src/Sp1SettlementVerifier.sol` | `constructor` | `assign:2` | [TEST] `contracts/test/GatewaySettlementVerifier.t.sol`; [ARG] | Stores the verifier address and the guest program key as immutables. A zero value yields an adapter that rejects everything. |
| `contracts/src/Sp1SettlementVerifier.sol` | `verify` | `ext-call:1, revert:2` | [TEST] `contracts/test/GatewaySettlementVerifier.t.sol`, `contracts/proof-test/Groth16Settlement.t.sol`; [ARG] | Unconfigured adapters and empty proofs revert. The public values are rebuilt on chain from the lobby's own arguments, so a proof for another opening, stream or result cannot verify. |
| `contracts/src/WasmGame.sol` | `<top>` | `assign:2` | [TEST] `contracts/test/WasmGame.t.sol`; [ARG] | Two constants: a chunk is 24575 bytes (EIP-170 minus the STOP prefix) and a module is at most two chunks. |
| `contracts/src/WasmGame.sol` | `_load` | `assembly:1, assign:2` | [FUZZ] `contracts/test/WasmGame.t.sol`; [TEST] `contracts/test/WasmGame.t.sol`; [ARG] | `extcodecopy` writes `length <= into.length - at` bytes at offset `at` of `into`, which `wasm()` allocated at exactly `size` bytes. The copy skips the STOP byte. |
| `contracts/src/WasmGame.sol` | `_store` | `assembly:1, assign:4, revert:1` | [FUZZ] `contracts/test/WasmGame.t.sol`; [TEST] `contracts/test/WasmGame.t.sol`; [ARG] | `code` is allocated at `length + 12` bytes. The assembly writes the 12-byte prefix and `length <= data.length - from` bytes inside it, and a failed `create` reverts. The STOP prefix makes the stored bytes unexecutable. |
| `contracts/src/WasmGame.sol` | `constructor` | `assign:7, emit:1, keccak:1, revert:3` | [FUZZ] `contracts/test/WasmGame.t.sol`; [TEST] `contracts/test/WasmGame.t.sol`; [ARG] | Refuses an empty module, one above 49150 bytes and a zero initial state hash. All five values are immutable, and the bytes are also emitted in the deployment receipt. |
| `contracts/src/WasmGame.sol` | `wasm` | `assign:2` | [FUZZ] `contracts/test/WasmGame.t.sol`; [TEST] `contracts/test/WasmGame.t.sol`; [ARG] | Allocates exactly `size` bytes and fills them from at most two stored chunks. The fuzz test round-trips arbitrary modules. |

### 5. Settlement prover (`prover/`)

The SP1 guest replays a signed match in the same wasmi crate. Its proofs here are its own inline tests and the witness layout test.

| File | Scope | Ops | Proofs | Safety Argument |
| --- | --- | --- | --- | --- |
| `prover/guest/crypto.zig` | `<top>` | `export:4` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | The four `tg_*` exports take pointers to fixed-size arrays, except `tg_keccak256`, whose one caller passes a slice's own pointer and length. |
| `prover/guest/crypto.zig` | `addressOf` | `memcpy:1, slice:2` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | Copies bytes 12..32 of a 32-byte digest into a 20-byte array. Both ranges are constants the compiler checks. |
| `prover/guest/crypto.zig` | `recover` | `slice:3` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | `sig` is a 65-byte array, so `sig[0..32]`, `sig[32..64]` and `sig[64]` are in range at compile time. Non-canonical or zero scalars, a bad recovery id and the identity point are refused. |
| `prover/guest/crypto.zig` | `reduce` | `memcpy:1, slice:1` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | Copies 32 bytes into bytes 16..48 of a zeroed 48-byte array. Both sizes are constants. |
| `prover/guest/crypto.zig` | `sign` | `memcpy:4, slice:4, write:1` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | All four copies are between fixed-size arrays with constant ranges. A zero key, nonce, r or s is refused. Fixtures and tests call it; the guest only verifies. |
| `prover/guest/crypto.zig` | `tg_address` | `write:1` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | Writes one 20-byte address through a typed pointer that the Rust wrapper takes from a local array of the same size. A failure returns -1. |
| `prover/guest/crypto.zig` | `tg_ecrecover` | `write:1` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | Writes one 20-byte address through a typed pointer that the Rust wrapper takes from a local array of the same size. A failure returns -1. |
| `prover/guest/crypto.zig` | `tg_sign` | `write:1` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | Writes one 65-byte signature through a typed pointer that the Rust wrapper takes from a local array of the same size. A failure returns -1. |
| `prover/guest/crypto.zig` | `tg_keccak256` | `slice:1, write:1` | [TEST] `prover/guest/crypto.zig`, `prover/guest/src/lib.rs`; [ARG] | `input[0..len]` trusts its caller. The only caller is `keccak256` in `prover/guest/src/lib.rs`, which passes `as_ptr()` and `len()` of one live slice. |
| `prover/guest/src/lib.rs` | `address_of` | `unsafe:1` | [TEST] `prover/guest/src/lib.rs`, `prover/guest/crypto.zig`; [ARG] | Calls the Zig shim with pointers into live fixed-size Rust arrays, or one slice with its own length. The shim writes exactly the output size and keeps no pointer. |
| `prover/guest/src/lib.rs` | `ecrecover` | `unsafe:1` | [TEST] `prover/guest/src/lib.rs`, `prover/guest/crypto.zig`; [ARG] | Calls the Zig shim with pointers into live fixed-size Rust arrays, or one slice with its own length. The shim writes exactly the output size and keeps no pointer. |
| `prover/guest/src/lib.rs` | `keccak256` | `unsafe:1` | [TEST] `prover/guest/src/lib.rs`, `prover/guest/crypto.zig`; [ARG] | Calls the Zig shim with pointers into live fixed-size Rust arrays, or one slice with its own length. The shim writes exactly the output size and keeps no pointer. |
| `prover/guest/src/lib.rs` | `sign` | `unsafe:1` | [TEST] `prover/guest/src/lib.rs`, `prover/guest/crypto.zig`; [ARG] | Calls the Zig shim with pointers into live fixed-size Rust arrays, or one slice with its own length. The shim writes exactly the output size and keeps no pointer. |
| `prover/guest/src/lib.rs` | `encode` | `cast:3, heap:1` | [TEST] `prover/guest/src/lib.rs`, `prover/test/witness.test.mjs`; [ARG] | Host and test tooling. It narrows lengths that `parse` bounds on the way back in: a module of at most 65536 bytes and a move of at most 1024. |
| `prover/guest/src/lib.rs` | `hash_words` | `heap:1` | [TEST] `prover/guest/src/lib.rs`; [ARG] | One `Vec` of exactly `words.len() * 32` bytes, dropped on return. |
| `prover/guest/src/lib.rs` | `parse` | `cast:4, heap:1` | [TEST] `prover/guest/src/lib.rs`, `prover/test/witness.test.mjs`; [ARG] | Every field is read through the bounds-checked `Reader`. The module is at most 65536 bytes and a move at most 1024 before a slice is taken, and the event count must fit the remaining input at 68 bytes each before `Vec::with_capacity` reserves anything. |
| `prover/guest/src/lib.rs` | `verify` | `cast:4` | [TEST] `prover/guest/src/lib.rs`, `test/proof/verify.mjs`; [ARG] | The casts widen a loop index and a seat that `parse` proved 0 or 1, so `w.seats[seat]` is in range. A move after a terminal result, a failed step, a wrong signer or a non-terminal end rejects the witness. |
| `prover/guest/src/main.rs` | `main` | `heap:1` | [TEST] `test/proof/verify.mjs`; [ARG] | The native replay path formats the 160 public bytes as hex. On the zkVM target the other `main` is compiled, which commits the same bytes or panics on a rejected witness. |
| `prover/host/src/main.rs` | `claim_of` | `heap:1` | [TEST] `prover/test/witness.test.mjs`, `test/proof/verify.mjs`; [ARG] | Refuses public values that are not exactly five ABI words before it borrows any field from them. |
| `prover/host/src/main.rs` | `parse_args.set` | `heap:1` | [TEST] `test/proof/verify.mjs`; [ARG] | Builds one error string when two actions are given. Command-line tooling that runs on the operator's machine. |
| `prover/host/src/main.rs` | `run` | `heap:5` | [TEST] `test/proof/verify.mjs`; [ARG] | Copies the public values out of the SP1 SDK three times and builds two error strings. It compares the proof's public values with its own execution before it writes a proof. |
| `prover/host/src/tests.rs` | `claim_checks_length_and_padding` | `unwrap:1` | [TEST] `prover/host/src/tests.rs`; [ARG] | Test code, not linked into the prover. The unwrap is on a claim the test has just built with valid length and padding. |
| `prover/host/src/tests.rs` | `execute_keeps_an_existing_proof_consistent` | `unwrap:5` | [TEST] `prover/host/src/tests.rs`; [ARG] | Test code, not linked into the prover. Each unwrap is a file operation in a directory the test created, where failure is a test failure. |
| `prover/host/src/tests.rs` | `new` | `unwrap:1` | [TEST] `prover/host/src/tests.rs`; [ARG] | Test code, not linked into the prover. Creates a directory named after the process. `create_dir` fails instead of reusing one that exists. |
| `prover/host/src/tests.rs` | `parse` | `heap:1` | [TEST] `prover/host/src/tests.rs`; [ARG] | Test code, not linked into the prover. Copies a few literal arguments into the parser under test. |
| `prover/host/src/tests.rs` | `publish_replaces_the_whole_set` | `unwrap:5` | [TEST] `prover/host/src/tests.rs`; [ARG] | Test code, not linked into the prover. Each unwrap is a file operation in a directory the test created, where failure is a test failure. |
| `prover/host/src/tests.rs` | `read_only_output_is_rejected_before_proving` | `unwrap:2` | [TEST] `prover/host/src/tests.rs`; [ARG] | Test code, not linked into the prover. Changes permissions only on a directory the test created, and restores them before the assertion. |
| `prover/host/src/tests.rs` | `writable_check_leaves_nothing_behind` | `unwrap:2` | [TEST] `prover/host/src/tests.rs`; [ARG] | Test code, not linked into the prover. Each unwrap is a file operation in a directory the test created, where failure is a test failure. |

### 6. Board renderer (`renderer/`)

Presentation only. The signed event log decides outcomes, so a renderer fault can mislead the eye but cannot change a state, a signature or a settlement.

| File | Scope | Ops | Proofs | Safety Argument |
| --- | --- | --- | --- | --- |
| `renderer/arcade.zig` | `<top>` | `export:11, extern:23, static:4` | [TEST] `test/integrity.test.mjs`, `test/browser/commands.mjs`; [ARG] | Four statics hold the scene, palette, pose and ink. Their arrays have fixed sizes (9 cells, 64 tokens, 128 records). The 23 `extern` functions are raylib and libm, linked by Emscripten, and the 11 exports take only scalars. |
| `renderer/arcade.zig` | `allows` | `intCast:1` | [TEST] `test/browser/commands.mjs`; [ARG] | Returns false unless `0 <= move <= 31`, then casts the move to the `u5` shift of the 32-bit options mask. |
| `renderer/arcade.zig` | `box` | `write:4` | [TEST] `test/browser/commands.mjs`; [ARG] | Writes three-element vertex arrays with indices `axis`, `u` and `v`, each computed modulo 3. |
| `renderer/arcade.zig` | `drawLines` | `intCast:1` | [TEST] `test/browser/commands.mjs`; [ARG] | `@intCast(st.hover)` runs only inside the branch that checked `hover` is a cell index 0..8. |
| `renderer/arcade.zig` | `drawScene` | `intCast:1` | [TEST] `test/browser/commands.mjs`, `test/browser/view.mjs`; [ARG] | The hover index is cast after `st.hover >= 0`, and it is only compared, never used as an index. |
| `renderer/arcade.zig` | `drawTakeaway` | `intCast:1` | [TEST] `test/browser/commands.mjs`; [ARG] | `@intCast(st.hover)` runs only when `hover > 0` and `allows(hover)` hold. |
| `renderer/arcade.zig` | `pickScene` | `intCast:1` | [TEST] `test/browser/commands.mjs`, `test/browser/view.mjs`; [ARG] | Returns a record index below `record_count`, which is at most 128, so it fits an `i32`. |
| `renderer/arcade.zig` | `rgb` | `truncate:3` | [TEST] `test/browser/commands.mjs`; [ARG] | Three intended truncations split a 24-bit colour into its bytes. |
| `renderer/arcade.zig` | `stage_lines` | `intCast:2, write:2` | [TEST] `test/browser/commands.mjs`; [ARG] | The shift is `index * 2` for `index < 9`, at most 16, and the cell value is masked to two bits before the cast. Both writes index nine-element arrays with `index < 9`. |
| `renderer/arcade.zig` | `stage_pick` | `intCast:2` | [TEST] `test/browser/commands.mjs`; [ARG] | Casts a cell index below 9 and a pile offset that is non-negative because `index < remaining`. |
| `renderer/arcade.zig` | `stage_scene` | `intCast:1` | [TEST] `test/browser/commands.mjs`, `test/browser/view.mjs`; [ARG] | Clamps the record count to 0..128 before the cast. |
| `renderer/arcade.zig` | `stage_scene_item` | `intCast:1, write:1` | [TEST] `test/browser/commands.mjs`, `test/browser/view.mjs`; [ARG] | Returns unless `0 <= index < 128`, then writes one record into the 128-element array. |
| `renderer/arcade.zig` | `stage_takeaway` | `intCast:2, write:4` | [TEST] `test/browser/commands.mjs`; [ARG] | Pile and remaining counts are clamped to 0..64 before the casts, and the loop writes the two 64-element token arrays with `index < 64`. |

<!-- MEMORY_AUDIT_REGISTRY_END -->

## Keeping the audit current

```sh
python3 scripts/check-memory-audit.py             # the CI gate
python3 scripts/check-memory-audit.py --stats     # counts for the summary table
python3 scripts/check-memory-audit.py --scaffold  # rows for scopes this file lacks
python3 scripts/check-memory-audit.py --self-test # shows that drift fails
```

When the linter reports drift, read the changed function, update its `Ops` cell and its argument, and add evidence for the new operation. Do not copy the new signature in without reading the code: the count is the trigger, the argument is the audit.
