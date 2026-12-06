# Base Arcade (`tevm-games`)

[![CI](https://github.com/evmts/tevm-games/actions/workflows/ci.yml/badge.svg)](https://github.com/evmts/tevm-games/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Local-first browser and macOS arcade bringing 20 Base utilities, Zig/WASM games, raylib boards, and verifiable state channels on Base together. Look up a transaction, request USDC by QR, check a lending position, or play Lines and Takeaway.

[Open the arcade](https://games.tevm.sh/) · [Catalog & verification](docs/arcade.md) · [Base utilities](docs/utilities.md) · [Command-K & agents](docs/command-k.md) · [Asset integrity](docs/integrity.md) · [Mac wallet](native/README.md)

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

Open `http://127.0.0.1:4376`. Open a game for local practice, or choose **Create** to copy the MCP configuration into your agent. The local server and the MCP process share a SQLite catalogue. The web app caches its shell, interpreter, and renderer for offline use. Two people can play a practice game on one device. For a previously opened live match, the browser replays its saved signed moves offline; signing a new live move requires reconnecting.

Open **Play → Find my tables** to recover the connected wallet’s seats from confirmed Base history, including after a reload or on a fresh device. Leaving a table keeps the seat. An unfilled table can be refunded by its player, and either player can refund a match after its settlement deadline. Refunds credit the wallet in the lobby contract; **Withdraw** transfers the credit in a separate wallet-approved transaction.

## Create a game

Ask the connected agent to call `games/guide`. Write the rules in Zig and compile them to a standalone WASM module with the flags in the guide. Call `games/create` with its absolute file path, a name, and a description. The module's Keccak-256 hash identifies the game.

A new game receives a browser play page and a game-scoped MCP connection supporting local practice, paid lobbies, and signed live moves. Games with confirmed Base lobbies can also be discovered from a fresh client using their module hash. To add a custom board, write a Zig view using [`games/view.zig`](games/view.zig) (see [`games/takeaway-view.zig`](games/takeaway-view.zig)). Compile the rules and view separately, run `node scripts/attach-view.mjs rules.wasm view.wasm game.wasm`, and pass the combined file to `games/create` so its hash commits to both modules. Games without a view use byte-entry controls.

See [`games/takeaway.zig`](games/takeaway.zig) for a complete game and [`games/abi.zig`](games/abi.zig) for the state/move layout. Every game call starts a fresh, fuel-limited `wasmi` instance. The browser and Cloudflare Worker run a WASM build of `wasmi`, and the SP1 guest links the same Rust crate.

## Play over a channel

A Base transaction establishes the game module, seats, hub, verifier, and fee. The second seat opens the channel. Players sign off-chain moves; both clients and the hub independently verify signatures, replay the Zig WASM, and derive the next state from the ordered event log. Rendering, frame timing, and camera state stay local.

The hub submits its canonical stream in both modes: `TrustMeBro` accepts its claim and `ZK` additionally verifies the SP1 Groth16 execution proof. The operator sets prices at deployment. Settlement credits both seat fees to the immutable payout recipient; the deployer and hub signer have separate addresses and cannot redirect those fees. Paid games are tested on local Anvil. The production site offers free practice until the operator funds the hub and configures a verified Base payout recipient. The standalone client runs without a wallet or a network configuration.

`channel/` holds the reusable replay protocol. `network/` connects it to Base using `@tevm/effect` and `voltaire-effect`. `worker/` serves the Cloudflare relay with one Durable Object per match. `prover/` contains the SP1 guest, CPU prover, and witness format.

## Build, test & verify

The repository includes the compiled games, interpreter, raylib renderer, and contract descriptors so normal builds use committed artifacts. To rebuild them from source, install **Zig 0.16.0** (strictly byte-pinned for `generated/games.json` Keccak-256 hashes), `solc`, a Rust toolchain with the `wasm32-unknown-unknown` target, Emscripten `4.0.20`, and the `raylib` `5.5` source. Activate the Emscripten environment, set `RAYLIB_SRC` to the raylib source checkout, then run `bun run artifacts`.

```sh
bun run build                # VibeLang typecheck + Vite web & Cloudflare Worker builds
bun run test                 # Node integration, WASM runtime & prover suites (needs Zig 0.16.0, solc, anvil)
bun run test:fuzz            # WASM playout & adversarial fuzz suite (600 playouts, 2,000+ malformed probes)
bun run bench                # WASM tick/playout & state encoding benchmarks (add -- --smoke for CI mode)
bun run test:contracts       # Foundry Solidity unit & stateful invariant suite (forge test --root contracts)
bun run test:proof           # Settle committed signed match with a real SP1 Groth16 proof on a local EVM
```

Browser tests use an externally installed Playwright via `PLAYWRIGHT_MODULE`. Set `ARCADE_BROWSER_SEATS=1` when running the multiplayer test to exercise paid seat recovery and wallet actions in Chromium against local Anvil.

### Contributor & CI Notes

- See [`AGENTS.md`](AGENTS.md) for the Zig `0.16.0` byte-pin, WASM ABI invariants, and Jujutsu (`jj`) workflow.
- Contributor agent flows and scheduled maintenance workflows live in `.smithers/flows/` and `.smithers/workflows/` (orchestrated via [Smithers](https://smithers.sh)).
- The three first-party package archives under `.packages/` pin unpublished `@tevm/effect`, `voltaire-effect`, and `@smthrs/chain` builds; normal installs use `bun.lock`.

## License

[MIT](LICENSE)
