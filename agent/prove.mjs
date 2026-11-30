import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bytesOf, encodeWitness } from "../prover/witness.mjs"

const run = promisify(execFile)

export async function proveTerminalMatch(network, input) {
  const match = await network.witness(input.game,input.matchId)
  if (match.head !== input.head) throw new Error("The match changed before proving.")
  const dir = await mkdtemp(join(tmpdir(),"tevm-game-proof-"))
  try {
    const witness = join(dir,"witness.bin")
    await writeFile(witness,encodeWitness({...match,module:bytesOf(match.module,"module")}),{mode:0o600})
    const executable = process.env.TEVM_GAMES_PROVER || "tevm-games-prover"
    await run(executable,["--prove","--witness",witness,"--out",dir],{env:{...process.env,SP1_PROVER:"cpu"},maxBuffer:1024*1024})
    const publicValues = await readFile(join(dir,"public.bin"))
    if (publicValues.toString("hex") !== match.publicValues.slice(2)) throw new Error("SP1 output differs from local replay.")
    const proof = await readFile(join(dir,"proof.bin"))
    if (!proof.length) throw new Error("SP1 produced an empty proof.")
    return "0x"+proof.toString("hex")
  } finally { await rm(dir,{recursive:true,force:true}) }
}
