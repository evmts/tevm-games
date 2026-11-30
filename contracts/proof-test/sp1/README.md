# SP1 Groth16 verifier fixture

These unmodified Solidity sources come from Succinct Labs' `sp1-contracts` v5.0.0 at revision `512b5e029abc27f6e46a3c7eba220dac83ecc306`. They retain their original license identifiers and attribution. This verifier accepts the `0xa4594c59` proof selector. [Pinned upstream source](https://github.com/succinctlabs/sp1-contracts/tree/512b5e029abc27f6e46a3c7eba220dac83ecc306/contracts/src/v5.0.0)

Run `bun run test:proof` from the repository root for the signed one-move Takeaway fixture in `test/proof/fixture`. The command verifies the signed witness and all 160 public bytes in the browser's wasmi runtime, then uses Foundry's local EVM. It checks the official verifier, the settlement adapter, rejection of a changed final state or program key, the hub's authority to submit, and withdrawal of both fees to the immutable service-payment recipient. Foundry and a local Solidity compiler are required. Set `FORGE` or `SOLC` to select their executables.

Use `bun run test:proof <prover-output-directory> <independently-replayed-expected.bin>` for another proof from the same guest. The adapter check supports any terminal game. The paid-lobby fixture uses the published sample's exact opening. Set `TEVM_GAMES_PROVER` to the built host executable to also compare its independently derived `--key` against the released program key. Ordinary tests run offline independently of proof generation.

To reproduce the signed fixture, run `node --import=vibelang/register test/proof/generate.mjs <vector-directory>` and pass its `witness.bin` to `tevm-games-prover --prove`. The guest ELF which supplied the fixture's public verification key has SHA-256 `9ba913c3db78aab79afc59ca05b533f3e824331e867c5f880dbaacec82df02d4`.
