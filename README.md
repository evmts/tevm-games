# Base Arcade

[![CI](https://github.com/evmts/tevm-games/actions/workflows/ci.yml/badge.svg)](https://github.com/evmts/tevm-games/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Base Arcade brings 20 Base utilities and two games together on the web and Mac. Look up a transaction, request USDC by QR, check a lending position, or play Lines and Takeaway. [Open the arcade](https://games.tevm.sh/) · [Catalog and verification](docs/arcade.md) · [Mac wallet](native/README.md)

Games use Zig rules compiled to WebAssembly and a Zig/raylib board. The web client caches practice games for offline play. VibeLang powers the Effect UI shell, channel replay, lobby access and Smithers workflows.

Press **⌘K** (Ctrl-K on Windows or Linux) for all utilities, games and wallet actions. Type a slash command or pair your own Claude Code, Codex or ACP agent to ask a question. [Command-K and agent setup](docs/command-k.md)

## Run locally

```sh
bun install --frozen-lockfile
bun run build
bun start
```

Open http://127.0.0.1:4376. Open a game for local practice, or choose **Create** to copy the MCP configuration into your agent. The local server and the MCP process share a SQLite catalogue. The web app caches its shell, interpreter and renderer for offline use. Two people can play a practice game on one device. For a previously opened live match, the browser replays its saved signed moves offline. Signing a new live move requires reconnecting.

Open **Play → Find my tables** to recover the connected wallet’s seats from confirmed Base history, including after a reload or on a fresh device. Leaving a table keeps the seat. An unfilled table can be refunded by its player, and either player can refund a match after its settlement deadline. Refunds credit the wallet in the lobby contract. **Withdraw** transfers the credit in a separate wallet-approved transaction.

## Create a game

Ask the connected agent to call `games/guide`. Write the rules in Zig and compile them to a standalone WASM module with the flags in the guide. Call `games/create` with its absolute file path, a name and a description. The module's Keccak-256 hash identifies the game. A new game has a browser play page and a game-scoped MCP connection. Its browser page supports local practice, paid lobbies and signed live moves using the game's move bytes. Games with confirmed Base lobbies can also be discovered from a fresh client using their module hash. To add a custom board, write a Zig view using `games/view.zig`. The example in `games/takeaway-view.zig` draws pieces and defines clickable moves. Compile the rules and view separately, then run `node scripts/attach-view.mjs rules.wasm view.wasm game.wasm` and give the combined file to `games/create`. Its hash commits to both modules. The browser runs the view against the locally replayed state and raylib draws the result. Games without a view use byte-entry controls.

See `games/takeaway.zig` for a complete game and `games/abi.zig` for the state/move layout. All game calls start a fresh, fuel-limited wasmi instance. The browser and Worker run a WASM build of the interpreter. The SP1 guest links the same Rust crate.

## Play over a channel

A Base transaction establishes the game module, seats, hub, verifier, and fee. The second seat opens the channel. Players sign off-chain moves. Both clients and the hub independently check signatures, replay the Zig WASM, and derive the next state from the ordered event log. Rendering, frame timing, and camera state stay local.

The hub submits its canonical stream in both modes. TrustMeBro accepts its claim and ZK additionally verifies the SP1 execution proof. The operator sets prices at deployment. Settlement credits both seat fees to the immutable payout recipient. The deployer and hub signer have separate addresses and cannot redirect those fees. Paid games are tested on local Anvil. The production site offers free practice until the operator funds the hub and configures a verified Base payout recipient. The standalone client runs without a wallet or a network configuration.

`channel/` holds the reusable replay protocol. `network/` connects it to Base using Tevm Effect and Voltaire Effect. `worker/` serves the Cloudflare relay with one Durable Object per match. `.smithers/flows/` defines the durable agent operations. `prover/` contains the SP1 guest, CPU prover and witness format.

## Build from source

The repository includes the compiled games, interpreter, raylib renderer and contract descriptors. Ordinary client builds use these artifacts. To rebuild them, install Zig 0.16, solc, a Rust toolchain with the wasm32-unknown-unknown target, Emscripten 4.0.20 and the raylib 5.5 source. Activate the Emscripten environment, set RAYLIB_SRC to the raylib source checkout, then run `bun run artifacts`.

Use `bun run test` for the project's Node integration suite, with Zig 0.16.0, solc and Foundry's anvil on PATH. Use `bun run test:fuzz` for high-iteration WASM playout and adversarial input fuzzing (600+ randomized playouts and 2,000+ malformed state/move/module probes), `bun run bench` (or `bun run bench -- --smoke`) for WASM tick/playout and state encoding benchmarks, `bun run test:contracts` (`forge test --root contracts`) for the Solidity unit and stateful invariant suite, and `bun run test:proof` to settle the committed signed match with a real SP1 Groth16 proof on a local EVM. See [AGENTS.md](AGENTS.md) for the Zig 0.16.0 byte-pin and maintainer conventions. The browser tests use an externally installed Playwright through PLAYWRIGHT_MODULE. Set ARCADE_BROWSER_SEATS=1 when running the multiplayer test to exercise paid seat recovery and wallet actions in Chromium against local Anvil.

The three first-party package archives under `.packages/` pin the unpublished Tevm Effect, Voltaire Effect and Smithers chain builds used here. Repacking those is a maintainer operation. Normal installs use the committed lockfile.
