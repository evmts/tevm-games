// Today's Zk settlement, run with the repository's committed contracts, witness and Groth16 proof.
import assert from "node:assert/strict"
import { abis, chain, deployment, encode, hex, keccak256, read, solidity } from "./harness.mjs"
import { accounts } from "./table.mjs"

const word = (bytes, at) => hex(bytes.subarray(at, at + 32))
const FIXTURE = "test/proof/fixture/"

/** The committed witness: one signed move from the shipped client. Offsets are in prover/guest/src/lib.rs. */
export function fixture() {
  const witness = read(FIXTURE + "witness.bin")
  const committed = read(FIXTURE + "public.bin")
  const address = at => hex(witness.subarray(at, at + 20))
  const length = witness.readUInt32BE(245)
  const events = witness.subarray(249 + length + 4)
  const size = events.readUInt16BE(1)
  const signature = events.subarray(3 + size)
  const v = signature[64]
  return {
    module: Uint8Array.from(witness.subarray(249, 249 + length)),
    lobby: address(12), rules: address(64), verifier: address(117), hub: address(169), seats: [address(189), address(209)],
    stream: "0x" + Buffer.concat([Buffer.from([events[0] | (v % 27) << 1]), events.subarray(1, 3 + size), signature.subarray(0, 64)]).toString("hex"),
    committed: hex(committed),
    claim: { openingHash: word(committed, 0), eventStreamCommitment: word(committed, 32), eventCount: BigInt(word(committed, 64)), finalStateHash: word(committed, 96), result: Number(word(committed, 128)) },
    proof: hex(read(FIXTURE + "proof.bin")),
    key: read(FIXTURE + "vkey.txt").toString().trim(),
  }
}

/** The original Zk path with the committed Groth16 proof, as contracts/proof-test does it. */
export async function original() {
  const f = fixture()
  const net = await chain(100)
  for (const address of [accounts.deployer, f.hub, ...f.seats]) await net.fund(address)
  const files = ["sp1/ISP1Verifier.sol", "sp1/v6.1.0/Groth16Verifier.sol", "sp1/v6.1.0/SP1VerifierGroth16.sol"]
  const built = solidity({ ...Object.fromEntries(files.map(name => [name, read("contracts/proof-test/" + name)])),
    "Sp1SettlementVerifier.sol": read("contracts/src/Sp1SettlementVerifier.sol"), "ISettlementVerifier.sol": read("contracts/src/ISettlementVerifier.sol") })
  const verifier = await net.deploy(accounts.deployer, built("sp1/v6.1.0/SP1VerifierGroth16.sol", "SP1Verifier").creation)
  const adapterBuild = built("Sp1SettlementVerifier.sol", "Sp1SettlementVerifier")
  const adapter = await net.deploy(accounts.deployer, adapterBuild.creation, adapterBuild.abi, [verifier.address, f.key])
  await net.setCode(f.verifier, await net.code(adapter.address))
  const rules = await net.deploy(accounts.deployer, deployment.WasmGame, abis.game, [hex(f.module), keccak256("0x0100")])
  await net.setCode(f.rules, await net.code(rules.address))
  const lobby = await net.deploy(accounts.deployer, deployment.GameLobby, abis.lobby, [{ hub: f.hub, payoutRecipient: accounts.payout, zkVerifier: f.verifier, feeTrustMeBro: 1n, feeZk: 10n, joinWindow: 600n, settleWindow: 3600n }])
  await net.setCode(f.lobby, await net.code(lobby.address))
  const create = await net.send(f.seats[0], f.lobby, encode(abis.lobby, "create", [f.rules, "0x" + "00".repeat(32), 1, 0]), 10n)
  const join = await net.send(f.seats[1], f.lobby, encode(abis.lobby, "join", [1n]), 10n)
  const record = await net.call(f.lobby, abis.lobby, "getGame", [1n])
  const { openingHash, ...claim } = f.claim
  assert.equal(record.openingHash, openingHash)
  const settle = (from, proof = f.proof) => net.send(from, f.lobby, encode(abis.lobby, "settle", [1n, claim, "0x0001", proof]))
  return { f, net, create, join, settle }
}
