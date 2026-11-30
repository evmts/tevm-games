import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Layer } from "effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { FetchHttpClient } from "effect/http"
import { HttpTransport } from "@tevm/effect"
import { GROTH16_GATEWAY, verifyBaseGateway } from "./gateway.vibe"
import { Eip712Live } from "voltaire-effect/crypto"
import { nodeGameLayer } from "../../agent/runtime.mjs"
import { decodeWitness, encodeWitness } from "../../prover/witness.mjs"
import { proofVector } from "./vector.vibe"

const fixture = fileURLToPath(new URL("fixture/", import.meta.url))
const inputs = process.argv.slice(2)
if (inputs.length !== 0 && inputs.length !== 2) {
  throw Error("usage: bun run test:proof [<prover output directory> <independently replayed expected.bin>]")
}
const [proofDirectory = fixture, expectedFile] = inputs
const [proof, committed, programText, pinnedText, witnessBytes] = await Promise.all([
  readFile(resolve(proofDirectory, "proof.bin")),
  readFile(resolve(proofDirectory, "public.bin")),
  readFile(resolve(proofDirectory, "vkey.txt"), "utf8"),
  readFile(resolve(fixture, "vkey.txt"), "utf8"),
  readFile(resolve(fixture, "witness.bin"))
])
const program = programText.trim()
assert.match(program, /^0x[0-9a-fA-F]{64}$/)
assert.equal(program, pinnedText.trim(), "proof key differs from the released guest program key")
if (process.env.TEVM_GAMES_PROVER) {
  const derived = execFileSync(process.env.TEVM_GAMES_PROVER, ["--key"], { encoding: "utf8" }).trim()
  assert.equal(program, derived, "proof key differs from the built guest")
}
assert.equal(committed.length, 160)
assert.equal(proof.length, 356, "expected the v6 Groth16 header and proof")
assert.equal(proof.subarray(0, 4).toString("hex"), "4388a21c", "expected the active SP1 v6.1.0 circuit")

// Replay the shipped deterministic Takeaway transcript in the same wasmi runtime as the browser.
// The vector derives the opening, signed move and final claim independently of the proof.
const { module } = decodeWitness(witnessBytes)
const runtime = "0x" + Buffer.from(module).toString("hex")
const services = Layer.mergeAll(nodeGameLayer, Eip712Live, VoltaireAbiCodecLive)
const vector = await Effect.runPromise(proofVector({ runtime }).pipe(Effect.provide(services)))
assert.deepEqual(Buffer.from(encodeWitness({ ...vector, module })), witnessBytes, "signed fixture mismatch")
const { openingHash, head, count, stateHash, result } = vector.expected
const word = value => BigInt(value).toString(16).padStart(64, "0")
const localClaim = Buffer.from(openingHash.slice(2) + head.slice(2) + word(count) + stateHash.slice(2) + word(result), "hex")
const expected = expectedFile ? await readFile(expectedFile) : localClaim
assert.deepEqual(committed, expected, "SP1 public values differ from the independent signed replay")

const root = fileURLToPath(new URL("../../contracts/", import.meta.url))
const args = ["test", "--offline", "--root", root, "--match-contract", "Groth16SettlementTest", "-vv"]
// Operator output can represent a different lobby opening. Its verifier test uses the supplied claim.
if (!committed.equals(localClaim)) args.push("--match-test", "test_RealProofVerifiesAndRejectsChangedFinalStateAndProgram")
const systemSolc = process.env.PATH?.split(delimiter).map(directory => resolve(directory, "solc")).find(existsSync)
const solc = process.env.SOLC || systemSolc
if (solc) args.push("--use", solc)
const baseRpc = process.env.ARCADE_TEST_BASE_RPC
if (baseRpc) {
  const transport = HttpTransport(baseRpc).pipe(Layer.provide(FetchHttpClient.layer))
  const verified = await Effect.runPromise(verifyBaseGateway(program, "0x" + committed.toString("hex"), "0x" + proof.toString("hex"))
    .pipe(Effect.provide(Layer.merge(transport, VoltaireAbiCodecLive))))
  console.log("Base verified the proof at safe block " + BigInt(verified.number) + " (" + verified.hash + ") through " + verified.verifier)
  args.push("--fork-url", baseRpc, "--fork-block-number", BigInt(verified.number).toString())
}
const foundryForge = resolve(homedir(), ".foundry/bin/forge")
const forge = process.env.FORGE || (existsSync(foundryForge) ? foundryForge : "forge")
execFileSync(forge, args, {
  stdio: "inherit",
  env: {
    ...process.env,
    FOUNDRY_PROFILE: "proof",
    ARCADE_TEST_GATEWAY: baseRpc ? GROTH16_GATEWAY : "0x0000000000000000000000000000000000000000",
    ARCADE_TEST_GAME_MODULE: runtime,
    ARCADE_TEST_GROTH16_VKEY: program,
    ARCADE_TEST_GROTH16_PROOF: "0x" + proof.toString("hex"),
    ARCADE_TEST_GROTH16_PUBLIC: "0x" + committed.toString("hex")
  }
})
