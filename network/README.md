# Base multiplayer

The public network configuration names a Base RPC, the lobby, the first block to scan and the two built-in game publications. Set `ARCADE_PUBLIC_NETWORK` to JSON with this shape when starting the local companion or deploying the Cloudflare Worker. The RPC URL is public and must be usable by players' browsers.

```json
{
  "rpc": "https://your-base-rpc.example",
  "lobby": "0x...",
  "firstBlock": 12345678,
  "rules": { "lines": "0x...", "takeaway": "0x..." }
}
```

`network/client.vibe` reads confirmed Base events, requests a wallet for paid actions and obtains the current per-seat fee. `create` and `join` submit a wallet transaction and wait for Base's safe head. `submit` requests the seated player's EIP-712 signature. Games run with `GameRuntime` and use `@tevm/effect` and `voltaire-effect` for Base RPC, ABI encoding, hashing and signatures.

`network/lobby.vibe` loads each published module, checks its hash and executes `game_initial` in wasmi. Lines and Takeaway use the two WASM modules bundled with the client. A different module can use its own publication and game-scoped agent. The confirmed opening binds both seats, the module, initial state, Base chain and deployment, game ID, proof mode, fee, hub and deadlines.

The HTTP hub accepts `GET /api/matches/<matchId>` and `POST /api/matches/<matchId>/events`. The match ID is `8453:<lobby address>:<game id>`. The browser, local companion and Cloudflare Worker replay the same signed moves. `network/store.vibe` applies each append atomically to one SQLite event stream. A repeated event is idempotent, and a conflicting turn is rejected.

The hub submits its canonical stream head in both settlement modes. A seat may sign alternative legal moves at one turn. The hub orders the accepted moves and selects the stream for settlement. TrustMeBro accepts the hub’s claim. ZK also verifies the pinned program's proof against the opening, stream head, event count, final state hash and result. The settled fees become withdrawable hub credit. An unfilled lobby can be cancelled. Once an active game expires without settlement, both seats can reclaim their fee. See `contracts/src/GameLobby.sol` for the public entry points and `prover/README.md` for the proving toolchain.

`test/multiplayer.test.mjs` deploys the lobby and Zig game modules to a local Anvil chain. It opens and plays a game with two wallets, checks the SQLite relay, runs the production Worker in workerd, withdraws the settlement fees and exercises publication and replay of a custom game. Run it with `node --import=vibelang/register --test test/multiplayer.test.mjs` and Foundry's `anvil` on `PATH`.

## Run the paid hub

Run `bun run operator` on the operator machine with ARCADE_PUBLIC_NETWORK, ARCADE_RELAY_URL, and ARCADE_OPERATOR_RPC. The last setting points to the private signing RPC for the hub account named by the Base lobby. Keep that endpoint out of the browser, Worker bindings and agent MCP configuration. For ZK tables the same machine needs the SP1 prover described in `prover/README.md`.

The operator discovers funded matches from confirmed Base history and replays each terminal stream from its configured relay. A Smithers settlement flow generates the selected proof, sends the exact settlement transaction from the hub, and checks the recorded commitment on Base. Its journal lives in ARCADE_DATA_DIR. Use `bun run operator --once` to reconcile once. Regular operation also reconciles games that finished while the operator was down.

## Production hostname

Alchemy deploys the production Worker with the `production` stage. Vercel already hosts the authoritative DNS for `tevm.sh`. The `evmts/tevm-games` Vercel project forwards `games.tevm.sh` to the production Worker using the two rewrites in `deploy/domain/vercel.json`. The root needs an explicit rewrite. The second rewrite covers assets, service workers and the relay API. To update the routing, deploy from `deploy/domain` under the `evmts` scope. Normal arcade releases only update the Cloudflare Worker. The `preview` stage is a separate Worker.

Keep paid tables disabled until contract receipts are confirmed, the operator can settle canonical matches, and the onchain fee recipient is verified. Check released proofs against the active canonical Succinct gateway on Base before configuring a ZK lobby. A frozen selector requires an upgrade.
