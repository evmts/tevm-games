import { mkdir, mkdtemp, readFile, writeFile, copyFile, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import assert from "node:assert/strict"
import { Effect, Layer } from "effect"
import { Eip712Live } from "voltaire-effect/crypto"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { nodeGameLayer } from "../../agent/runtime.mjs"
import { compileGame } from "../../scripts/compile-games.mjs"
import { encodeWitness } from "../../prover/witness.mjs"
import { proofVector } from "./vector.vibe"

const output = process.argv[2]
if (!output) throw new Error("Pass an output directory.")
await mkdir(output,{recursive:true})
const work = await mkdtemp(join(tmpdir(),"tevm-zig-vector-"))
let runtime
try {
  for (const file of ["abi.zig","takeaway.zig"]) {
    const input = new URL("../../games/"+file,import.meta.url)
    if (file === "abi.zig") await copyFile(input,join(work,file))
    else {
      const source = (await readFile(input,"utf8")).replace("pile: u8 = 13", "pile: u8 = 1")
      await writeFile(join(work,file),source)
    }
  }
  runtime = compileGame(join(work,"takeaway.zig"))
} finally {
  await rm(work, {recursive:true, force:true})
}
const vector = await Effect.runPromise(proofVector({runtime}).pipe(Effect.provide(Layer.mergeAll(nodeGameLayer,Eip712Live,VoltaireAbiCodecLive))))
assert.equal(vector.expected.result,1)
const module = Buffer.from(runtime.slice(2),"hex")
await writeFile(join(output,"witness.bin"),encodeWitness({...vector,module}))
const {openingHash,head,count,stateHash,result} = vector.expected
const word = n => n.toString(16).padStart(64,"0")
await writeFile(join(output,"expected.bin"),Buffer.from(openingHash.slice(2)+head.slice(2)+word(count)+stateHash.slice(2)+word(result),"hex"))
await writeFile(join(output,"vector.json"),JSON.stringify(vector,null,2))
console.log("Generated signed terminal position for "+basename(output))
