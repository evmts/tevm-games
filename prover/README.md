# prover

SP1 settlement proof for any Zig game that implements the five-export Wasm protocol.

The guest and each game client use the same pinned wasmi interpreter. The guest verifies
the signatures on every move and commits the terminal state to Base settlement.

```
 relay events + Base opening + game.wasm
              |
              v
   witness.mjs  encodeWitness          deterministic bytes ("TGW1")
              |
              v  raw stdin
   +--------------------------------------------+
   | guest (riscv64im, SP1 6.10.0)               |
   |  parse witness                             |
   |  moduleHash  = keccak256(module)           |
   |  state0      = run(module, initial)        |
   |  openingHash = GameLobby._openingHash(...) |
   |  per event:  run(step), run(result),       |
   |              EIP-712 digest, ecrecover,    |
   |              signer == seats[seat],        |
   |              head = digest                 |
   +--------------------------------------------+
              |  raw commit, 160 bytes
              v
   abi.encode(openingHash, head, count, stateHash, result)
              |
              v
   Sp1SettlementVerifier.verify -> ISP1Verifier.verifyProof(programVKey, publicValues, proof)
```

## Files

| File | Contents |
| --- | --- |
| `guest/src/lib.rs` | Witness parser, opening hash, EIP-712 move digest, replay, `verify` |
| `guest/src/main.rs` | SP1 entrypoint. On a native target: `tevm-games-guest <witness.bin>` replays without SP1 |
| `guest/crypto.zig` | Keccak-256 and Ethereum `ecrecover` on Zig `std.crypto`, linked as a static library |
| `guest/build.rs` | Runs `zig build-lib` for riscv64im (guest) or the host |
| `host/src/main.rs` | CLI: `--key`, `--execute`, `--prove` |
| `witness.mjs` | `encodeWitness`, `decodeWitness`, `decodePublicValues`, and a CLI |
| `test/witness.test.mjs` | Layout, round trip and rejection tests for the serializer |

Direct dependencies: `sp1-zkvm`, `sp1-sdk` at `=6.10.0`, and `tevm-game-runtime`
at `../runtime`. Crypto is Zig `std.crypto`; no Rust crypto crate and no SP1 patch crate.

## What the proof states

For the committed `(openingHash, head, count, stateHash, result)`:

1. `openingHash` equals `GameLobby._openingHash` with typehash
   `keccak256("TevmGames.WasmOpening.v1")`, `rulesCodeHash = keccak256(module)` and
   `initialStateHash = keccak256(game_initial())`. The lobby compares `openingHash` with the
   one it stored at `join`, which binds chain, lobby, game ID, module, settings, mode,
   verifier, fee, hub, both seats and both deadlines.
2. `count >= 1` events were applied in order. Event `n` was applied to a non-terminal state
   by `game_step(state, seat, data)`.
3. Seat `seats[seat]` signed the EIP-712 `Move` of `channel/Channel.vibe` for event `n`:
   domain `{ "Tevm Games", "1", chainId, lobby }`, message
   `(openingHash, n, previous head, seat, data, keccak256(new state), game_result(new state))`.
4. `head` is the digest of the last move, starting from `openingHash`. `stateHash` is
   `keccak256` of the last state, and `result` is its `game_result`, in `1..=3`.

A wire event's `turn`, `previous`, `stateHash` and `result` are not in the witness. The guest
derives them, so a signature over different values fails recovery.

## Witness

Big-endian, no padding, no trailing bytes. `guest/src/lib.rs` holds the offset table.

```
"TGW1" | chainId u64 | lobby 20 | gameId 32 | rules 20 | settingsHash 32 | mode u8
       | verifier 20 | feePerSeat 32 | hub 20 | seat0 20 | seat1 20
       | openedAt u64 | settleDeadline u64
       | moduleLen u32 | module | eventCount u32
       | { seat u8 | dataLen u16 | data | signature 65 } * eventCount
```

```sh
node prover/witness.mjs match.json game.wasm witness.bin
```

`match.json` is `{ "opening": {...}, "events": WireEvent[] }`. `opening` holds `chainId`,
`lobby`, `gameId`, `rules`, `settingsHash`, `mode`, `verifier`, `feePerSeat`, `hub`,
`seats`, `openedAt`, `settleDeadline`, all read from confirmed Base state (`getGame`, `hub()`).

## Run

The CPU host uses the released `guest/tevm-games.elf`. Building the host requires Rust, Cargo and the Protocol Buffers compiler (`protoc`). The SP1 6.10.0 guest toolchain and Zig 0.16 are needed when rebuilding the guest from source.

```sh
cd prover/host
cargo run --release -- --key
cargo run --release -- --execute --witness ../../witness.bin
cargo run --release -- --prove   --witness ../../witness.bin --out ../../proof
```

| Flag | Output |
| --- | --- |
| `--key` | `programVKey` for the `Sp1SettlementVerifier` constructor |
| `--execute` | Claim fields, the 160 public bytes, cycle count. No proof |
| `--prove` | `proof.bin` (the `proof` argument of `GameLobby.settle`), `public.bin`, `vkey.txt`, `settlement.json`, `proof.sp1` |

The CPU prover executes the guest, produces Groth16, verifies the proof locally and checks that its public values match. The final wrap uses the official Succinct gnark container and requires a Docker-compatible command named `docker`. The SDK downloads and caches its v6.1.0 circuit parameters on first use. Set `SP1_GROTH16_CIRCUIT_PATH` to select the cache directory.

The arcade's `match/prove` flow calls this binary locally. Set `TEVM_GAMES_PROVER` to its absolute path, or place `tevm-games-prover` on the agent's path. The flow checks the returned public values against its own replay before returning the proof for an on-chain settlement.

## Reproduce

From the repository root, with Zig 0.16, the SP1 6.10.0 toolchain and the Rust host toolchain installed:

```sh
zig test prover/guest/crypto.zig
cargo test --locked --manifest-path prover/guest/Cargo.toml
node --test prover/test/witness.test.mjs
node --import=vibelang/register test/proof/generate.mjs /tmp/tevm-proof-vector
cargo run --locked --release --manifest-path prover/host/Cargo.toml -- \
  --execute --witness /tmp/tevm-proof-vector/witness.bin --out /tmp/tevm-proof-vector/executed
cmp /tmp/tevm-proof-vector/expected.bin /tmp/tevm-proof-vector/executed/public.bin
```

The fixture compiles a one-piece Takeaway game from Zig, signs its terminal move using the VibeLang client and checks all five ABI words from SP1 independently. Keep the guest release profile's full LTO disabled so the SP1 toolchain can lower atomic operations for its single RISC-V hart. For a guest upgrade, run `cargo prove build --locked` inside `prover/guest`. Set `TEVM_GAMES_GUEST_ELF` to the candidate ELF when building the host, generate and verify a real proof, then release that same ELF and program key together.

Run `bun run test:proof` from the repository root to replay the committed signed fixture and verify its Groth16 proof against the settlement contracts. To verify freshly generated output using independently derived public values, run:

```sh
bun run test:proof /path/to/proof /tmp/tevm-proof-vector/expected.bin
```

Foundry opens both seats in a local EVM with Base's chain ID, checks the proof, rejects changed claims, and verifies that the designated payout recipient receives both fees. See the [pinned Succinct verifier](../contracts/proof-test/sp1/README.md).

To check production routing, set `ARCADE_TEST_BASE_RPC=https://mainnet.base.org` when running `bun run test:proof`. It confirms the active v6.1.0 circuit and calls `verifyProof` on the canonical Base gateway at a safe block. Foundry then exercises escrow, settlement and withdrawal on a local fork of that block. The gateway address is listed in [Succinct’s deployment documentation](https://docs.succinct.xyz/docs/sp1/verification/contract-addresses).
