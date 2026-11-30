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

The hub submits its canonical stream head in both settlement modes. A seat may sign alternative legal moves at one turn. The hub orders the accepted moves and selects the stream for settlement. TrustMeBro accepts the hub’s claim. ZK also verifies the pinned program's proof against the opening, stream head, event count, final state hash and result. The settled fees become withdrawable credit for the immutable payout recipient. An unfilled lobby can be cancelled. Once an active game expires without settlement, both seats can reclaim their fee. See `contracts/src/GameLobby.sol` for the public entry points and `prover/README.md` for the proving toolchain.

`test/multiplayer.test.mjs` deploys the lobby and Zig game modules to a local Anvil chain. It opens and plays a game with two wallets, checks the SQLite relay, runs the production Worker in workerd, releases both settlement fees to the recipient and exercises publication and replay of a custom game. Run it with `node --import=vibelang/register --test test/multiplayer.test.mjs` and Foundry's `anvil` on `PATH`.

## Run the paid hub

Run `bun run operator` on the operator machine with ARCADE_PUBLIC_NETWORK, ARCADE_RELAY_URL, and ARCADE_OPERATOR_RPC. The last setting points to the private signing RPC for the hub account named by the Base lobby. Keep that endpoint out of the browser, Worker bindings and agent MCP configuration. For ZK tables the same machine needs the SP1 prover described in `prover/README.md`.

The operator discovers funded matches from confirmed Base history and replays each terminal stream from its configured relay. A Smithers settlement flow generates the selected proof, sends the exact settlement transaction from the hub, and checks the recorded commitment on Base. Its journal lives in ARCADE_DATA_DIR. Use `bun run operator --once` to reconcile once. Regular operation also reconciles games that finished while the operator was down.

## Deploy the Base contracts

Prepare a private operator settings file. Set `deployer` to the deployment-only address, `hub` to the settlement signer, and `recipient` to the currently verified Base payout address of `tevm.eth`. Use three distinct addresses. Each fee is the price of one seat in wei. Both windows are in seconds. The following values illustrate the file format.

```json
{
  "rpc": "https://mainnet.base.org",
  "deployer": "0x1111111111111111111111111111111111111111",
  "hub": "0x2222222222222222222222222222222222222222",
  "recipient": "0x3333333333333333333333333333333333333333",
  "trustFee": "5",
  "zkFee": "10",
  "joinWindow": "3600",
  "settleWindow": "7200",
  "zk": false
}
```

1. Run `bun run deploy:base gateway` to check the shipped proof against the canonical Base Groth16 gateway at a safe block. The verifier must accept the real claim and revert on a changed claim. Set `zk` to `true` only with a functioning route. A TrustMeBro-only plan deploys both WASM publications and the lobby. A ZK plan adds the pinned SP1 adapter before the lobby.
2. Run `bun run deploy:base plan settings.json plan.json`. This checks the current treasury resolution, reads the deployer's nonce and produces one exact transaction per deployment. The plan contains public data. Review the settings, predicted addresses and complete initcode hashes. Approve each `steps[].nonce` and `steps[].dataHash` in the deployment-only signer as `nonce` and `initCodeHash`. Nonces are decimal strings.
3. Set `ARCADE_DEPLOY_RPC` in the operator process to the private deployment-only signing endpoint. Run `bun run deploy:base apply plan.json`. Only this command can submit a transaction. Every deployment waits for a successful receipt on Base's canonical safe chain. Preserve the plan and adjacent transaction-hash journals. Run the same command after an interruption to recover a mined transaction or continue from the next unspent nonce.
4. Run `bun run deploy:base verify plan.json`. It independently checks the confirmed deployment blocks, roles, both on-chain seat quotes, windows, opening type hash, publication WASM and initial states. ZK also checks the immutable route, guest key and proof. Publish its `config` as `ARCADE_PUBLIC_NETWORK`. The first block is the actual confirmed lobby deployment block.

Anyone may call `withdrawServiceFees()`. The lobby transfers settled fees only to the immutable recipient. Refunded players withdraw their own credit with `withdraw()`.

Run `node --import=vibelang/register --test test/deploy-base.test.mjs` for a local TrustMeBro deployment and recovery rehearsal. Setting `ARCADE_BASE_FORK_RPC` to a Base archive read endpoint also exercises the real Groth16 gateway on an Anvil fork. The v5 regression uses its active historical route at block 45,000,000. Other routes use the current safe block. Set `ARCADE_BASE_FORK_BLOCK` to reproduce a specific archive block. All test transactions go to Anvil. The production gateway command always reads the current safe head.

## Production hostname

Alchemy deploys the production Worker with the `production` stage. Vercel already hosts the authoritative DNS for `tevm.sh`. The `evmts/tevm-games` Vercel project forwards `games.tevm.sh` to the production Worker using the two rewrites in `deploy/domain/vercel.json`. The root needs an explicit rewrite. The second rewrite covers assets, service workers and the relay API. To update the routing, deploy from `deploy/domain` under the `evmts` scope. Normal arcade releases only update the Cloudflare Worker. The `preview` stage is a separate Worker.

Keep paid tables disabled until contract receipts are confirmed, the operator can settle canonical matches, and the onchain fee recipient is verified. Check released proofs against the active canonical Succinct gateway on Base before configuring a ZK lobby. A frozen selector requires an upgrade.

Before a production deployment, set `ARCADE_ENS_OWNER` to the verified company owner of `tevm.eth`. Run `node --import=vibelang/register agent/treasury.mjs --quote` to check registration and the Base payment record at a safe Ethereum block. The deployment refuses an expired name, a mismatched owner, or a different Base recipient. The read-only ENSv2 quote reports one year of rent and the separate temporary premium in six-decimal USDC units.
