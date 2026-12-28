# Verification

Formal proofs about the code every Tevm Games host runs. Two suites cover different ground and are tied to the shipped code in different ways.

| Suite | Reasons about | Tied to the code by |
| --- | --- | --- |
| [`lean/`](lean) | Rules, replay and ledger as mathematics: every state, every log, every amount | The differential fuzzer [`test/differential.mjs`](../test/differential.mjs), which runs the compiled Zig modules against the Lean model |
| [`smt/`](smt) | Machine integers: `i32`, `u8`, `usize` and `uint256` casts, bounds and wraparound | [`smt/model_pins.json`](smt/model_pins.json), which hashes the source text of every modeled function |

## Run selected checks

From the repository root, run `bash scripts/verify-all.sh lean-hygiene`
for the source hygiene check. The script runs a named gate once even if
you repeat it. Set `VERIFY_LOG_DIR` to choose where it writes
`lean-hygiene.log`. If any gate name is unknown, the script lists the
available gates and exits with status 2 without running the valid ones.
The [CLI tests](../test/verification-cli.test.mjs) check the exit status,
output and files left after each invocation.

## Lean 4

```sh
cd verify/lean && lake build
```

`TevmGamesSpec` is an executable model with no dependencies beyond the Lean core library:

| Module | Models |
| --- | --- |
| `TevmGamesSpec/Abi.lean` | `games/abi.zig`: `bounded`, `written`, and `Game(Rules)` |
| `TevmGamesSpec/Takeaway.lean` | `games/takeaway.zig` |
| `TevmGamesSpec/Lines.lean` | `games/lines.zig` |
| `TevmGamesSpec/Channel.lean` | `openChannel`, `propose` and `accept` in `channel/Channel.vibe`, `replayArchiveFrame` in `channel/Journal.vibe` |
| `TevmGamesSpec/Lobby.lean` | The escrow, credit and status rules of `contracts/src/GameLobby.sol` |
| `TevmGamesSpec/Main.lean` | The oracle executable `tevm-games-lean-ref` |

`TevmGamesVerify` contains 90 explicit theorem declarations about that model. The ones that matter most:

| Theorem | Statement |
| --- | --- |
| `TevmGames.gameStep_status_range` | For every rules file and every `i32` argument, `game_step` returns a value in `-7..=4096` |
| `TevmGames.Takeaway.playout_at_most_pile` | No Takeaway game has more than 13 moves |
| `TevmGames.Takeaway.winner_is_last_mover` | The seat that takes the last one wins |
| `TevmGames.Lines.place_no_opponent_line` | After a legal move every owned line belongs to the mover |
| `TevmGames.Lines.playout_at_most_nine` | No Lines game has more than 9 moves |
| `TevmGames.Lines.terminal_rejects` | A finished game accepts no further move |
| `TevmGames.Channel.replay_after_terminal` | No signed event can follow a terminal frame |
| `TevmGames.Channel.head_binds_log` | If the move hash is collision free, two logs with the same turn and head are the same log |
| `TevmGames.Lobby.settle_inv` and five more | Every transition keeps `balance = escrowed + totalCredits` |
| `TevmGames.Lobby.settle_live`, `refundExpired_live` | The checked escrow subtraction cannot revert, so funds are never stuck |
| `TevmGames.Lobby.refundUnfilled_outsider_iff` | In a solvent open game, an outsider can trigger a refund only after the join deadline and can always do so then |
| `TevmGames.Lobby.withdraw_effects`, `no_repeat_withdraw` | In the ledger model a withdrawal clears exactly one credit and debits its value from both totals. An immediate repeat fails. |
| `TevmGames.Lobby.no_double_settlement` | A settled game can be neither settled again nor refunded |

`TevmGamesVerify/Audit.lean` runs at build time. It fails the build if any theorem depends on `sorryAx`, on `Lean.ofReduceBool` (`native_decide`) or on any axiom other than `propext`, `Classical.choice` and `Quot.sound`, and if it finds fewer than 90 theorems.

`head_binds_log` takes collision freedom of the move hash as a hypothesis. Signatures are outside the model: `accept` in Lean is the protocol after the signer check.

## SMT

Volley (`games/volley.zig`) has SMT theorems and a native model test, [`test/zig/volley_model.zig`](../test/zig/volley_model.zig). It has no Lean model, so the Lean differential does not cover it.

```sh
python3 verify/smt/run_smt_suite.py               # pins, proof files, solver
python3 verify/smt/run_smt_suite.py --check       # pins and proof files only
python3 verify/smt/run_smt_suite.py --self-test   # the suite must fail on drift and on a false claim
python3 verify/smt/run_smt_suite.py --list
```

The generator holds 34 theorems and writes one file per theorem into [`smt/proofs/`](smt/proofs). Each file asserts the hypotheses and the negation of the claim, so Z3 must answer `unsat`. Each theorem with hypotheses has a companion in `smt/proofs/vacuity/` that asserts only the hypotheses and must answer `sat`.

Machine integers are bit-vectors of their real width. The `GameLobby` ledger theorems use linear integer arithmetic over `0..2^256-1` and state the range fact for every checked operation, because Z3 4.8 does not finish 256-bit adder equivalences reliably.

The suite fails closed:

| Event | Result |
| --- | --- |
| A pinned function's text changes | `--check` exits 1 and names the theorems to review |
| A pinned function is renamed or removed | Exit 1: the model is stale |
| `model_pins.json` is missing, or lacks a modeled function | Exit 1 |
| A committed `.smt2` file differs from the generator, or no theorem writes it | Exit 1 |
| Z3 answers anything but the expected word, times out or is missing | Exit 1 |

After reviewing a source change and the models that depend on it, run `python3 verify/smt/run_smt_suite.py --update-pins`.

## What is not proved

- The Zig compiler, wasmi and the SP1 circuit are trusted. The differential fuzzer and the hostile-module fuzzer test the first two.
- The SMT theorems model the pinned functions by hand. The pins detect a changed function. They cannot detect a model that was wrong from the start, which is what the differential fuzzer and the exhaustive Zig runs are for.
- The Lean lobby model follows one game and treats the escrow of every other game as one number.
