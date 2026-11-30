import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { decodeWitness } from "../../prover/witness.mjs"

const [proofDirectory, expectedFile] = process.argv.slice(2)
if (!proofDirectory || !expectedFile) {
  throw Error("usage: node test/proof/verify.mjs <prover output directory> <independently replayed expected.bin>")
}
const [proof, committed, program, expected] = await Promise.all([
  readFile(resolve(proofDirectory, "proof.bin")),
  readFile(resolve(proofDirectory, "public.bin")),
  readFile(resolve(proofDirectory, "vkey.txt"), "utf8"),
  readFile(expectedFile)
])
assert.equal(committed.length, 160)
assert.deepEqual(committed, expected, "SP1 public values differ from the local signed replay")
assert.equal(proof.length, 260, "expected a version selector and eight Groth16 proof words")
assert.match(program.trim(), /^0x[0-9a-fA-F]{64}$/)

const root = fileURLToPath(new URL("../../contracts/", import.meta.url))
const witness = decodeWitness(await readFile(resolve(dirname(expectedFile), "witness.bin")))
const args = ["test", "--offline", "--root", root, "--match-contract", "Groth16SettlementTest", "-vv"]
if (process.env.SOLC) args.push("--use", process.env.SOLC)
execFileSync(process.env.FORGE || "forge", args, {
  stdio: "inherit",
  env: {
    ...process.env,
    FOUNDRY_PROFILE: "proof",
    ARCADE_TEST_GAME_MODULE: "0x" + Buffer.from(witness.module).toString("hex"),
    ARCADE_TEST_GROTH16_VKEY: program.trim(),
    ARCADE_TEST_GROTH16_PROOF: "0x" + proof.toString("hex"),
    ARCADE_TEST_GROTH16_PUBLIC: "0x" + committed.toString("hex")
  }
})
