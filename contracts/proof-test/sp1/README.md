# SP1 Groth16 verifier fixture

These unmodified Solidity sources come from Succinct Labs' `sp1-contracts` v6.1.0 at revision `d3629729c3216eb51bd4859d027a8eb729399fa4`. They retain their original license identifiers and attribution. This verifier accepts the `0x4388a21c` proof selector. [Pinned upstream source](https://github.com/succinctlabs/sp1-contracts/tree/d3629729c3216eb51bd4859d027a8eb729399fa4/contracts/src/v6.1.0)

Run `bun run test:proof` from the repository root for the signed one-move Takeaway fixture in `test/proof/fixture`. The command verifies the signed witness and all 160 public bytes in the browser's wasmi runtime, then uses Foundry's local EVM. It checks the official verifier, the settlement adapter, rejection of a changed final state or program key, the hub's authority to submit, and withdrawal of both fees to the immutable service-payment recipient. Foundry and a local Solidity compiler are required. Set `FORGE` or `SOLC` to select their executables.

Use `bun run test:proof <prover-output-directory> <independently-replayed-expected.bin>` for another proof from the same guest. The adapter check supports any terminal game. The paid-lobby fixture uses the published sample's exact opening. Set `TEVM_GAMES_PROVER` to the built host executable to also compare its independently derived `--key` against the released program key. Ordinary tests run offline independently of proof generation.

To reproduce the signed fixture, run `node --import=vibelang/register test/proof/generate.mjs <vector-directory>` and pass its `witness.bin` to `tevm-games-prover --prove`. The guest ELF which supplied the fixture's public verification key has SHA-256 `9b1b275085c5d0de34797624f7ffcadaa327ece23acc7d1241ee91fb0fa686f3`.

Set `ARCADE_TEST_BASE_RPC` to a Base RPC URL to check the released gateway at a safe block and run the fee settlement on a local fork of that block. The check uses a read-only RPC connection.

On November 30, 2026, Base's gateway accepted the 356-byte fixture at block `64431423` (`0x26084e824e7eebb1b054a5642df689b6c3ef201419d0a21fddf2f7d97b760cd6`). The signed move replayed in 4,611,782 SP1 instructions. The proof has SHA-256 `25acdcb503d753c8ac265b777824c6168b4b25c78e8b1b84c586412588cd09ee`.
