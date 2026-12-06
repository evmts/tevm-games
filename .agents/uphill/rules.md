# Rules

Uphill writes these rules from each metric's `description`. Write code that meets them. `uphill` scores each metric against its target, and `uphill --compare HEAD --compact` lists what a change made worse.

## Formal Verification

Lean 4 theorems and pinned SMT-LIB2 proofs about the game rules, the channel replay and the lobby ledger.

- Never commit `sorry`, `admit`, `native_decide` or an `axiom` in verify/lean/**/*.lean; close every proof.
- Add Lean 4 theorems in verify/lean/TevmGamesVerify/ for game rules, channel replay and lobby escrow. At least 80.
- Add SMT-LIB2 proofs in verify/smt/run_smt_suite.py for integer casts, bounds and ledger arithmetic. At least 30.
- Pin the source of every modeled production function in verify/smt/model_pins.json. At least 30.

## Memory & Boundary Audit

MEMORY.md coverage of memory writes, casts, foreign calls, signature checks and escrow movements.

- Never allocate in games/abi.zig, games/lines.zig or games/takeaway.zig; game rules use the static workspace only.
- Keep MEMORY.md in step with the code; `python3 scripts/check-memory-audit.py` must report 0 drift.
- Back more MEMORY.md registry rows with an [FV] Lean or SMT proof. At least 40.
- Back more MEMORY.md registry rows with a [FUZZ] differential, generated or exhaustive target. At least 50.

## Fuzzing & Benchmarks

Differential, hostile-module and exhaustive targets, and the benchmark parity gate.

- Add fuzz, differential and exhaustive targets under test/fuzz*.mjs, test/differential.mjs and test/zig/. At least 15.
- Keep the 0-tolerance wasmi-against-V8 parity gate in bench/run.mjs and its `--prove-gate` check.

## Documentation

Local Markdown links resolve.

- Keep every relative Markdown link pointing at a file that exists.
