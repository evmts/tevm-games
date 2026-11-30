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

### Mac role signers

The local signer uses one encrypted Web3 V3 keystore per role. Keep the directory `~/.tevm-games/operations` owned by the operating user with mode `0700`. Put the keys in `deployer.json` and `hub.json` with mode `0600`. The two accounts must be distinct. The executable `wallet-password` in that directory must have mode `0700`, accept exactly one argument (`hub` or `deployer`), and supply that role's password on stdout. An absolute `passwordBinary` in the private policy can select another owner-only helper. The signer unlocks the selected key for each authorized transaction, independently checks its address, then clears the key buffer.

Create an owner-only `hub-policy.json` with this shape, replacing the placeholders with the deployed public addresses and your trusted Base RPC.

```json
{"account":"<hub address>","lobby":"<GameLobby address>","rpc":"<Base HTTPS RPC>","gasCap":"2000000","gasPriceCap":"5000000000"}
```

Create an owner-only `deployer-policy.json` containing the deployer address, the same RPC and an `approvals` list. From the reviewed deployment plan, copy each `steps[].nonce` and `steps[].dataHash` to `nonce` and `initCodeHash` respectively. Each approval permits exactly one full constructor payload at that nonce. The gas cap defaults to 7 million units for deployments or 2 million for settlements. The gas price cap defaults to 5 gwei, expressed in wei. Base can charge additional L1 data fees.

```json
{"account":"<deployer address>","rpc":"<Base HTTPS RPC>","approvals":[{"nonce":"0","initCodeHash":"<keccak256 of full constructor data>"}]}
```

Start the selected signer on the Mac with `node --import=vibelang/register agent/role-signer.mjs hub` or `node --import=vibelang/register agent/role-signer.mjs deployer`. It writes its random, per-process loopback endpoint to an owner-only `hub-rpc` or `deployer-rpc` file in the operations directory. Supply that file's contents privately to `ARCADE_OPERATOR_RPC` or `ARCADE_DEPLOY_RPC` in the corresponding local process. A graceful stop removes the endpoint file. After an unclean exit, confirm that process has exited before removing its stale endpoint file and restarting. Stop the deployer signer when its plan finishes.

The hub can submit zero-value `settle` calls only to the configured Base lobby, after verifying its on-chain hub address. Both roles check the Base chain ID, pending nonce, gas estimate and gas price before unlocking. One in-flight send is allowed per signer process. Browser requests are refused. Only a trusted process that can read the endpoint file should have access to it. A trusted Base RPC is required for estimates, nonces and broadcast. Settlement fees stay credited to the hub in GameLobby until withdrawn through a separate operator action.
