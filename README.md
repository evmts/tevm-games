# Base Arcade (`tevm-games`)

[![CI](https://github.com/evmts/tevm-games/actions/workflows/ci.yml/badge.svg)](https://github.com/evmts/tevm-games/actions/workflows/ci.yml) [![Verify](https://github.com/evmts/tevm-games/actions/workflows/verify.yml/badge.svg)](https://github.com/evmts/tevm-games/actions/workflows/verify.yml) [![Fuzz](https://github.com/evmts/tevm-games/actions/workflows/fuzz.yml/badge.svg)](https://github.com/evmts/tevm-games/actions/workflows/fuzz.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Local-first browser and macOS arcade bringing 20 Base utilities, Zig/WASM games, raylib boards, and verifiable state channels on Base together. Look up a transaction, request USDC by QR, check a lending position, or send a friend a link and play Volley, Lines or Takeaway for free.

[Open the arcade](https://games.tevm.sh/) · [Play a friend](docs/free-tables.md) · [Catalog & verification](docs/arcade.md) · [Base utilities](docs/utilities.md) · [Command-K & agents](docs/command-k.md) · [Asset integrity](docs/integrity.md) · [Mac wallet](native/README.md)

Games compile deterministic Zig rules to freestanding WebAssembly (`wasm32`) and render through a Zig/raylib board. The web client caches practice games and SHA-384-pinned assets for offline play. VibeLang and Effect power the UI shell, state-channel replay, and Base lobby integration.

Press **⌘K** (Ctrl-K on Windows or Linux) for all utilities, games, and wallet actions. Type a slash command or pair your own Claude Code, Codex, or ACP agent to ask a question. [Command-K and agent setup](docs/command-k.md)

## Tevm Ethereum Stack

Tevm Games sits at the **application layer of the Tevm Ethereum stack**, alongside [Stax](https://stack.tevm.sh) (the local-first full-stack Ethereum framework, Simulator Studio, and trustless wallet browser):

| Layer | Project | Role in Tevm Games |
| --- | --- | --- |
| **Primitives & Crypto** | **[Voltaire](https://voltaire.tevm.sh)** (`@tevm/voltaire`, `voltaire-effect`) | Address, ABI, Keccak-256 game module hashing, EIP-712 / transaction encoding, and isolated JavaScriptCore signing in the macOS Keychain wallet. |
| **TS Execution & RPC** | **[Tevm](https://tevm.sh)** (`@tevm/effect`) | First-party Base (`chainId: 8453`) RPC reads, contract attestations, simulations, and lobby interactions across `network/` and the 20 utilities. |
| **Native Zig Node** | **[ZEVM](https://zevm.sh)** | Short-lived trusted-mode Base fork simulator in the Apple-silicon macOS app (`native/`) that cross-checks transaction quotes against upstream Base RPC. |
| **EVM Engines** | **[Guillotine](https://guillotine.tevm.sh)** & **[guillotine-mini](https://mini.tevm.sh)** | High-performance Zig EVM engines underpinning the Tevm and ZEVM execution layer. |
| **State Channels & Games** | **Tevm Games** ([`games.tevm.sh`](https://games.tevm.sh)) | Fuel-limited `wasmi` Zig/WASM game rules, Zig/raylib boards, Cloudflare Durable Object relay, Base `GameLobby` / `WasmGame` contracts, and optional SP1 Groth16 settlement proofs. |

## Run locally

```sh
bun install --frozen-lockfile
bun run build
bun start
```

Open `http://127.0.0.1:4376`. Open a game for local practice, or choose **Create** to copy the MCP configuration into your agent. The local server and the MCP process share a SQLite catalogue. The web app caches its shell, interpreter, and renderer for offline use. Two people can play a practice game on one device, or one person can play the computer. For a previously opened live match, the browser replays its saved signed moves offline; signing a new move in a paid match requires reconnecting. A [free table](docs/free-tables.md#dropped-connections) signs the move offline and sends it later. A move you signed before the connection dropped is saved and sent again when it returns.

Open **Play → Find my tables** to recover the connected wallet’s seats from confirmed Base history, including after a reload or on a fresh device. Leaving a table keeps the seat. An unfilled table can be refunded by its player, and either player can refund a match after its settlement deadline. Refunds credit the wallet in the lobby contract; **Withdraw** transfers the credit in a separate wallet-approved transaction.

## Play a friend

1. [Run the arcade](#run-locally), open `http://127.0.0.1:4376/#/games`, find **Volley** and choose **Play a friend**. A link from your own machine only works on your own machine. To play across the internet, both of you need the same deployed arcade.
2. Send the link. Your friend opens it and chooses **Take your seat**. Nobody needs an account, a wallet or a download.
3. If a connection drops, keep playing. The signed move waits on the device and sends itself.
4. After the match, choose **Save match file**. From this checkout, check it with Node alone:

```sh
node agent/replay.mjs volley-1a2b3c4d.json
```

The file holds the game's rules and every signed move. The command is [one script](agent/replay.mjs) that needs no arcade, server or npm package, so you can also send it with the file. [How free tables work](docs/free-tables.md)

## Create a game

Ask the connected agent to call `games/guide`. Write the rules in Zig and compile them to a standalone WASM module with the flags in the guide. Call `games/create` with its absolute file path, a name, and a description. The module's Keccak-256 hash identifies the game.

A new game receives a browser play page and a game-scoped MCP connection supporting local practice, paid lobbies, and signed live moves. In practice, `practice/moves` lists the legal moves and `practice/reply` has the computer play the seat to move. They need no code from the game, whose moves must be one byte and whose seats must take turns. Games with confirmed Base lobbies can also be discovered from a fresh client using their module hash. To add a custom board, write a Zig view using [`games/view.zig`](games/view.zig) (see [`games/takeaway-view.zig`](games/takeaway-view.zig)). Compile the rules and view separately, run `node scripts/attach-view.mjs rules.wasm view.wasm game.wasm`, and pass the combined file to `games/create` so its hash commits to both modules. Games without a view use byte-entry controls.

See [`games/takeaway.zig`](games/takeaway.zig) for a complete game and [`games/abi.zig`](games/abi.zig) for the state/move layout. Every game call starts a fresh, fuel-limited `wasmi` instance. The browser and Cloudflare Worker run a WASM build of `wasmi`, and the SP1 guest links the same Rust crate.

## Play over a channel

A Base transaction establishes the game module, seats, hub, verifier, and fee. The second seat opens the channel. Players sign off-chain moves; both clients and the hub independently verify signatures, replay the Zig WASM, and derive the next state from the ordered event log. Rendering, frame timing, and camera state stay local.

The hub submits its canonical stream in both modes: `TrustMeBro` accepts its claim and `ZK` additionally verifies the SP1 Groth16 execution proof. The operator sets prices at deployment. Settlement credits both seat fees to the immutable payout recipient; the deployer and hub signer have separate addresses and cannot redirect those fees. Paid games are tested on local Anvil. The production site offers free practice until the operator funds the hub and configures a verified Base payout recipient. The standalone client runs without a wallet or a network configuration.

A signed move is saved in the browser before the hub receives it, so a lost answer or a reload does not lose the move or ask the wallet twice. [`sync/`](docs/sync.md) holds that logic as one file without dependencies, which you can use in your own turn-based game.

`channel/` holds the reusable replay protocol. `network/` connects it to Base using `@tevm/effect` and `voltaire-effect`. `worker/` serves the Cloudflare relay with one Durable Object per match. `prover/` contains the SP1 guest, CPU prover, and witness format.

## Build, test & verify

To try the interpreter offline with Node alone, follow the [pinned URL example](runtime/README.md#load-a-pinned-url). It loads the shipped runtime and prints Takeaway's initial state.

The repository includes the compiled games, interpreter, raylib renderer, and contract descriptors so normal builds use committed artifacts. To rebuild them from source, install **Zig 0.16.0** (strictly byte-pinned for `generated/games.json` Keccak-256 hashes), `solc`, a Rust toolchain with the `wasm32-unknown-unknown` target, Emscripten `4.0.20`, and the `raylib` `5.5` source. Activate the Emscripten environment, set `RAYLIB_SRC` to the raylib source checkout, then run `bun run artifacts`.

```sh
bun run build                # VibeLang typecheck + Vite web & Cloudflare Worker builds
bun run test                 # Node integration, WASM runtime & prover suites (needs Zig 0.16.0, solc, anvil)
bun run test:sync            # Arcade Sync: unit, guide and simulated-network suites (Node only)
bun run test:fuzz            # Playout, malformed-input and hostile-module fuzz (wasmi against V8 on generated modules)
bun run test:differential    # Compiled Zig modules against the Lean 4 reference and wasmi (run verify:lean first)
bun run test:zig             # Every state, seat and move of both games, natively with Zig safety checks on. Volley runs seeded states against a second model
bun run verify:lean          # Lean 4.35.0 proofs, axiom audit and the reference oracle (lake build)
bun run verify:smt           # Z3 proofs with source pins (python3 verify/smt/run_smt_suite.py)
bun run verify:audit         # MEMORY.md zero-drift audit (python3 scripts/check-memory-audit.py)
bun run bench                # Tick, playout and replay benchmarks with a 0-tolerance parity gate (add -- --smoke for CI mode)
bun run test:browser         # Chromium journeys against the build (needs Playwright, see below)
bun run test:contracts       # Foundry Solidity unit & stateful invariant suite (forge test --root contracts)
bun run test:proof           # Settle committed signed match with a real SP1 Groth16 proof on a local EVM
bash scripts/verify-all.sh   # One PASS or FAIL line per gate. Run test:proof separately.
```

Browser tests use a Playwright installed outside this repository. `test/browser/run.mjs` starts the server each suite needs, prints one PASS or FAIL line per suite, and exits with 1 when one fails.

```sh
export PLAYWRIGHT_MODULE=/path/to/node_modules/playwright/index.mjs
bun run build
bun run test:browser                 # every suite that needs no outside network
bun run test:browser guest commands  # named suites
bun run test:browser --network       # also the suites that read public Base
ARCADE_BROWSER=webkit bun run test:browser guest   # the invitation journey in WebKit or firefox
```

`commands` needs `cast`, `offline` needs Zig 0.16.0, and `paid-seats` needs `solc` and Foundry. `paid-seats` runs paid seat recovery and wallet actions against contracts on a local Anvil.

For a smaller run, pass gate names to `bash scripts/verify-all.sh`.
An unknown name exits with status 2 before any gate runs.
The [command tests](test/verification-cli.test.mjs) exercise this from outside the checkout.

The [view tests](test/games-decoding-property.test.mjs) enumerate all 19,683
Lines boards and all 65,536 two-byte Takeaway inputs. Lines offers only empty
cells. Takeaway rejects a remaining count above 13 or a seat above 1.
The [runtime tests](test/games.test.mjs) also compare the committed Wasm
bytes with the result of compiling the Zig sources.

### Verification, testing, safety audit & benchmarks

Every number below was measured in 4-vCPU Linux containers, by `bash scripts/verify-all.sh` or by the same gate on its own (Zig 0.16.0, Lean 4.35.0, Z3 4.8.12, Forge 1.10.1, Node 24.22.2). [`verify/README.md`](verify/README.md) explains each suite and how to keep it current.

| Gate | What it proves or checks | Measured result |
| --- | --- | --- |
| Lean 4 proofs ([`verify/lean`](verify/lean)) | Game ABI bounds, Takeaway and Lines rules, channel replay, lobby escrow | 90 explicit theorem declarations in 5 modules, 0 `sorry`, standard axioms only |
| SMT proofs ([`verify/smt`](verify/smt)) | Integer casts, slice bounds, termination bounds, ledger conservation, deadline exclusivity | 34 of 34 theorems `unsat`, 30 vacuity checks `sat`, 34 source functions pinned |
| Fail-closed checks | A flipped pin, an edited source function, a false claim and contradictory hypotheses must fail | 7 of 7 (SMT), 10 of 10 (audit) |
| Memory and boundary audit ([`MEMORY.md`](MEMORY.md)) | Every cast, write, foreign call, signature check and escrow movement has a row and an argument | 112 scopes in 23 files, 422 operations, 0 drift |
| Zig, Lean and wasmi differential ([`test/differential.mjs`](test/differential.mjs)) | The compiled modules, the Lean reference and the interpreter agree, reject codes included | 96,440 vectors, 0 mismatches, 57,609 also through wasmi |
| Exhaustive Zig rules ([`test/zig`](test/zig)) | No overflow, bad cast or out-of-bounds index on any input the rules can tell apart | 125,698,048 calls; game trees of 1,705 (Takeaway) and 255,168 (Lines) playouts |
| Volley against a bit-mask model ([`test/zig/volley_model.zig`](test/zig/volley_model.zig)) | 20,000 complete matches with every cell tried at every position, plus 2,000,000 damaged or arbitrary states | 13,559,156 step calls, 0 differences; matches of 7 to 25 moves |
| Hostile modules ([`test/fuzz-hostile.mjs`](test/fuzz-hostile.mjs)) | Fuel, memory, table and stack limits end in a named reason; wasmi equals V8 on generated modules | 30 limit cases, fuel threshold at 249,997 loop iterations, 1,500 modules and 4,500 calls equal |
| Playout fuzz ([`test/fuzz.mjs`](test/fuzz.mjs)) | Random playouts, malformed inputs and mutated modules never trap or corrupt the host | 900 playouts, 2,000 probes, 200 mutated modules |
| Node suites (`bun run test`) | Integration, runtime, channel, journal replay and prover layout | 188 pass, 0 fail, 9 skipped (they need a live Base RPC) |
| Foundry (`forge test --root contracts`) | Lobby, publication and verifier unit, fuzz and stateful invariant tests | 87 pass, 0 fail |
| Runtime crate (`cargo test --manifest-path runtime/Cargo.toml`) | Game ABI checks, input limits and fuel in the wasmi crate itself | 5 pass, 0 fail |
| Benchmark parity gate ([`bench/run.mjs`](bench/run.mjs)) | Every benchmarked call returns the same bytes on wasmi and V8 | 8,891 calls, 0 mismatches, tolerance 0 |

Benchmark medians from the same run (40 interleaved samples per row; `wasmi` is the shipped interpreter, `v8` the baseline):

| Workload | wasmi median | wasmi p95 | wasmi IQR | v8 median |
| --- | ---: | ---: | ---: | ---: |
| Lines: single step | 53.45 us | 61.00 us | 6.69 us | 34.47 us |
| Lines: 5-move playout | 351.02 us | 429.72 us | 39.94 us | 211.32 us |
| Lines: 9-move replay to a draw | 546.11 us | 683.91 us | 46.18 us | 327.28 us |
| Takeaway: single step | 36.22 us | 46.69 us | 5.28 us | 32.54 us |
| Takeaway: 5-move playout | 233.48 us | 278.58 us | 33.47 us | 200.84 us |
| Takeaway: 13-move replay | 507.64 us | 602.01 us | 81.58 us | 425.91 us |
| First step on a fresh interpreter (Lines, cold) | 366.83 us | 4003.79 us | 190.93 us | |

### Contributor & CI Notes

- See [`AGENTS.md`](AGENTS.md) for the Zig `0.16.0` byte-pin, WASM ABI invariants, and Jujutsu (`jj`) workflow.
- CI runs four workflows: `ci.yml` (tests and build), `verify.yml` (Lean, SMT, pins, audit, exhaustive Zig, runtime crate), `fuzz.yml` (every push plus a nightly campaign with a fresh seed) and `uphill.yml` (quality metrics from [`.agents/uphill/uphill.yaml`](.agents/uphill/uphill.yaml)).
- Contributor agent flows and scheduled maintenance workflows live in `.smithers/flows/` and `.smithers/workflows/` (orchestrated via [Smithers](https://smithers.sh)).
- Normal installs use `bun.lock` and the published `@tevm/effect@2.0.1`. The local archives in `.packages/` still supply `voltaire-effect` and `@smthrs/chain`.

## License

[MIT](LICENSE)
