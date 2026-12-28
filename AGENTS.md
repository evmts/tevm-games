# Tevm Games (`evmts/tevm-games`)

Maintainer and autonomous agent guide for Base Arcade (`tevm-games`).

## VCS & Dependency Policy

- Use **Jujutsu (`jj`)** for version control (`jj status`, `jj diff`, `jj describe`, `jj git fetch`, `jj git push`). Never invoke raw `git` commands directly.
- Tevm Games is an application-layer Tevm Ethereum stack repo (`@tevm/voltaire`, `voltaire-effect`, `@tevm/effect`, native `ZEVM` fork simulation). Adding another third-party dependency requires Will's approval.

## Critical Byte-Pin: Zig 0.16.0 & `generated/games.json`

- Every game's deterministic rules live in Zig (`games/lines.zig`, `games/takeaway.zig`, `games/volley.zig`, `games/abi.zig`) and compile to standalone WebAssembly modules committed in [`generated/games.json`](generated/games.json).
- Each game is identified on-chain and in the lobby by the **Keccak-256 hash of its compiled WASM bytes**.
- **Zig `0.16.0` is strictly pinned** (matching [`.github/workflows/ci.yml`](.github/workflows/ci.yml)). Never regenerate [`generated/games.json`](generated/games.json) with Zig `0.15.x` or `0.17.x`—compiler codegen differences change the Keccak-256 hashes and invalidate existing game anchors and tests (`test/games.test.mjs`).
- Do not modify `games/*.zig` or `generated/games.json` unless you intentionally compile with Zig `0.16.0` and update all dependent hashes/proofs.

## WASM Arcade Architecture

- **Deterministic WASM Rules (`games/`)**: Pure freestanding `wasm32` modules with fixed 2-page (128 KiB) memory, zero imports, and the 5-function ABI (`game_abi`, `game_buffer`, `game_initial`, `game_step`, `game_result`).
- **Pinned `wasmi` Runtime (`runtime/`)**: [`runtime/wasmi.wasm`](runtime/wasmi.wasm) + [`runtime/host.mjs`](runtime/host.mjs) execute every game call inside a fresh, fuel-limited `wasmi` instance. Browser, Cloudflare Worker (`worker/`), Node agent (`agent/`), and SP1 ZK guest (`prover/`) all execute identical semantics.
- **Visual Board (`renderer/`)**: Zig + raylib board consuming replayed state at arbitrary frame rate; the signed event log alone determines outcomes.
- **Application & Protocol Stack**: VibeLang + Effect UI shell (`src/`), channel replay protocol (`channel/Rules.vibe`), Base network integration (`network/` via `@tevm/effect` and `voltaire-effect`), native Apple-silicon ZEVM fork simulation (`native/`), and contributor/CI durable flows under `.smithers/` ([Smithers](https://smithers.sh)).
- **Documentation Surfaces**: Keep [`README.md`](README.md), [`docs/arcade.md`](docs/arcade.md), [`docs/utilities.md`](docs/utilities.md), [`docs/command-k.md`](docs/command-k.md), [`docs/integrity.md`](docs/integrity.md), [`docs/sync.md`](docs/sync.md), and [`native/README.md`](native/README.md) in sync with code and verified links.

## Foundry Contracts & Stateful Invariants (`contracts/`)

- Base contracts (`contracts/src/`) govern game publication (`WasmGame`), paid lobbies, seat escrow/refunds, hub settlement, and ZK settlement verification (`GameLobby`, `GatewaySettlementVerifier`).
- [`contracts/test/GameLobbyInvariant.t.sol`](contracts/test/GameLobbyInvariant.t.sol) runs Foundry stateful invariant fuzzing alongside unit suites (`GameLobby.t.sol`, `WasmGame.t.sol`, `GatewaySettlementVerifier.t.sol`) — 87 tests total.

## Formal Verification, Pins & the Memory Audit

- **Lean 4.35.0** ([`verify/lean`](verify/lean)): `TevmGamesSpec` is the executable model of `games/abi.zig`, `games/takeaway.zig`, `games/lines.zig`, `channel/Channel.vibe`, `channel/Journal.vibe` and the `GameLobby` ledger. `TevmGamesVerify` holds the theorems. Never commit `sorry`, `admit`, `native_decide` or an `axiom`: `TevmGamesVerify/Audit.lean` fails the build on any axiom outside Lean's standard three.
- **SMT** ([`verify/smt/run_smt_suite.py`](verify/smt/run_smt_suite.py)): theorems live in the Python generator, which writes `verify/smt/proofs/*.smt2`. Never edit a `.smt2` file by hand.
- **Source pins** ([`verify/smt/model_pins.json`](verify/smt/model_pins.json)): editing a pinned function in `games/`, `runtime/`, `channel/`, `contracts/src/` or `scripts/compile-games.mjs` fails `--check`. Re-read the SMT theorems and Lean definitions the failure names, fix the models, then run `python3 verify/smt/run_smt_suite.py --update-pins`. Never update a pin without that review.
- **Memory audit** ([`MEMORY.md`](MEMORY.md)): adding a cast, a slice, a write, an `unsafe` block, an external call or a storage assignment to an audited function changes its operation count and fails [`scripts/check-memory-audit.py`](scripts/check-memory-audit.py). Update the row's `Ops` cell, its argument and its evidence. `--scaffold` prints rows for new scopes.
- **Differential oracle**: `test/differential.mjs` needs `verify/lean/.lake/build/bin/tevm-games-lean-ref`. A change to game rules must keep the Zig module, the Lean model and wasmi equal on every vector.
- **Uphill** ([`.agents/uphill/rules.md`](.agents/uphill/rules.md)): `npx uphill` scores the metrics in `.agents/uphill/uphill.yaml` against `.agents/uphill/uphill.baseline.yaml`.

## Verification, Fuzzing & Benchmark Commands

Run all gates before committing or pushing:

```sh
# Install dependencies
bun install --frozen-lockfile

# Build web app and Cloudflare Worker (includes VibeLang typecheck)
bun run build

# Node integration, WASM runtime, and prover test suites
bun run test

# Playout, malformed-input and hostile-module fuzzing (fuel, memory and table limits; wasmi against V8)
bun run test:fuzz

# Lean 4 proofs, axiom audit and the reference oracle, then the Zig <-> Lean <-> wasmi differential
bun run verify:lean
bun run test:differential

# Z3 proofs, source pins, and proof that the suite fails closed
bun run verify:smt
python3 verify/smt/run_smt_suite.py --check
python3 verify/smt/run_smt_suite.py --self-test

# MEMORY.md zero-drift audit
bun run verify:audit

# Every state of Lines and Takeaway, and Volley against a second model, natively with Zig 0.16.0 safety checks on
bun run test:zig

# Tick, playout and replay benchmarks (median/p95/p99/IQR, wasmi and V8 interleaved, 0-tolerance parity gate)
bun run bench
bun run bench -- --smoke
bun run bench -- --prove-gate

# Foundry unit + stateful invariant test suite (87/87 tests)
forge test --root contracts

# All of the above in order
bash scripts/verify-all.sh
```

- Changes to the visual stage must also pass the Chromium offline test.
- Changes to the SP1 proof guest (`prover/`) require a signed game replay (`bun run test:proof`) and real verifier test before publishing a new program key.
- Keep all local Markdown links valid (enforced by `.smithers/workflows/gardening.ts`).
