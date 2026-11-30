// Files hold public addresses, nonces, calldata and transaction hashes. The signer URL stays in the process.
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpTransport } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { nodeGameLayer } from "../agent/runtime.mjs"
import { audit, base, bounds, broadcast, checkGateway, confirmed, deploymentGas, makePlan, nextNonce, recover, signerAccount } from "../network/deploy.vibe"

const defaults = new URL("../test/proof/fixture/",import.meta.url)
export async function loadFixture() {
  const [proof, publicValues, vkey] = await Promise.all(["proof.bin","public.bin","vkey.txt"].map(name => readFile(new URL(name, defaults))))
  return {proof:"0x"+proof.toString("hex"), publicValues:"0x"+publicValues.toString("hex"), vkey:vkey.toString("utf8").trim()}
}

export function runtime(url) {
  return ManagedRuntime.make(Layer.mergeAll(
    HttpTransport(url).pipe(Layer.provide(FetchHttpClient.layer)), VoltaireAbiCodecLive, nodeGameLayer
  ))
}

class DeploymentInputError extends Error {}

function validateSettings(raw) {
  if (!raw || typeof raw !== "object") throw new DeploymentInputError("Expected a settings object.")
  const {deployer,hub,recipient,trustFee,zkFee,joinWindow,settleWindow,zk,rpc} = raw
  for (const [key,value] of Object.entries({deployer,hub,recipient})) {
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value) || /^0x0{40}$/.test(value)) throw new DeploymentInputError("Invalid " + key + " address.")
  }
  const roles = [deployer,hub,recipient].map(value=>value.toLowerCase())
  if (new Set(roles).size !== 3) throw new DeploymentInputError("Use three distinct deployment, hub and payout accounts.")
  for (const [key,value] of Object.entries({trustFee,zkFee,joinWindow,settleWindow})) {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw new DeploymentInputError(key + " must be a decimal integer string.")
  }
  if (BigInt(zkFee) <= BigInt(trustFee) || BigInt(zkFee) >= 2n**256n) throw new DeploymentInputError("ZK fee must exceed the TrustMeBro fee and fit uint256.")
  for (const value of [joinWindow,settleWindow]) if (BigInt(value) === 0n || BigInt(value) >= 2n**64n) throw new DeploymentInputError("Windows must be positive uint64 seconds.")
  if (typeof zk !== "boolean") throw new DeploymentInputError("Choose zk true or false.")
  let endpoint
  try { endpoint = new URL(rpc) } catch { throw new DeploymentInputError("Invalid public Base RPC URL.") }
  if (!["https:","http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new DeploymentInputError("Use a public RPC URL without credentials or query parameters.")
  return {deployer:roles[0],hub:roles[1],recipient:roles[2],trustFee,zkFee,joinWindow,settleWindow,zk,rpc:endpoint.href}
}

const json = value => JSON.stringify(value,(_key,item)=>typeof item === "bigint" ? item.toString() : item,2)+"\n"

async function createFile(file, contents) {
  await mkdir(dirname(file),{recursive:true})
  await writeFile(file,contents,{flag:"wx",mode:0o600})
}

const usersafe = error => error?._tag === "DeployError" ? error.message : "Base RPC or local journal failed. Check connectivity, inputs and the selected signer. Resume using the same plan."

// The production guard verifies current control of tevm.eth and its Base payout record on Ethereum.
async function productionRecipient(recipient, env) {
  const { verifyTreasuryRecipient } = await import("../agent/treasury.mjs")
  return verifyTreasuryRecipient(recipient, env)
}

export async function command(args, env=process.env, verifyRecipient=productionRecipient) {
  const [mode,file,out] = args
  if (!["gateway","plan","apply","verify"].includes(mode) || (mode !== "gateway" && !file) || (mode === "plan" && !out)) {
    throw new DeploymentInputError("usage: deploy-base gateway | plan <settings.json> <plan.json> | apply <plan.json> | verify <plan.json>")
  }
  const fixture = await loadFixture()
  if (mode === "gateway") {
    const client = runtime(env.ARCADE_READ_RPC || "https://mainnet.base.org")
    try { return await client.runPromise(checkGateway(fixture)) } catch(error) { throw new DeploymentInputError(usersafe(error)) }
    finally { await client.dispose() }
  }
  let record
  try { record = JSON.parse(await readFile(resolve(file),"utf8")) } catch { throw new DeploymentInputError("Cannot read the public deployment input JSON.") }
  const settings = validateSettings(mode === "plan" ? record : record.settings)
  await verifyRecipient(settings.recipient,env)
  const client = runtime(settings.rpc)
  let signer
  let stage = "Base deployment preflight"
  try {
    await client.runPromise(base())
    if (settings.zk) await client.runPromise(checkGateway(fixture))
    const fresh = mode === "plan"
    if (!fresh && (record.version !== 1 || !Array.isArray(record.steps) || !record.steps.length || !/^(0|[1-9][0-9]*)$/.test(record.steps[0].nonce) || !Number.isSafeInteger(record.startBlock) || record.startBlock < 0)) throw new DeploymentInputError("Invalid saved deployment plan.")
    const nonce = fresh ? await client.runPromise(nextNonce(settings.deployer)) : BigInt(record.steps[0].nonce)
    const startBlock = fresh ? (await client.runPromise(bounds())).startBlock : record.startBlock
    const plan = await client.runPromise(makePlan(settings,fixture,nonce,startBlock))
    const manifest = {version:1,...plan}
    if (fresh) {
      await createFile(resolve(out),json(manifest))
      return {plan:resolve(out), deployer:settings.deployer, hub:settings.hub, recipient:settings.recipient,
        steps:plan.steps.map(({name,nonce,address,dataHash}) => ({name,nonce,address,dataHash}))}
    }
    if (json(manifest) !== json(record)) throw new DeploymentInputError("Saved plan differs from the rebuilt deployment. Do not broadcast.")
    if (mode === "apply") {
      if (!env.ARCADE_DEPLOY_RPC) throw new DeploymentInputError("Set ARCADE_DEPLOY_RPC to the private Base deployer RPC.")
      signer = runtime(env.ARCADE_DEPLOY_RPC)
      await signer.runPromise(signerAccount(settings.deployer))
    }
    let firstBlock
    for (const step of plan.steps) {
      stage = "Verifying " + step.name + " deployment"
      const journal = resolve(file) + "." + step.name + ".tx"
      let hash
      try { hash = (await readFile(journal,"utf8")).trim() } catch(error) { if (error.code !== "ENOENT") throw error }
      if (hash && !/^0x[0-9a-f]{64}$/.test(hash)) throw new DeploymentInputError("Invalid transaction hash in step journal.")
      if (!hash) {
        hash = await client.runPromise(recover(settings.deployer,step,startBlock))
        if (!hash && !signer) throw new DeploymentInputError("Unconfirmed deployment. Run apply with the same plan to resume.")
        if (!hash) {
          if (step.name === "lobby") {
            await verifyRecipient(settings.recipient,env)
            if (settings.zk) await client.runPromise(checkGateway(fixture))
          }
          const gas = await client.runPromise(deploymentGas(settings.deployer,step))
          stage = "Submitting " + step.name + " deployment"
          hash = await signer.runPromise(broadcast(settings.deployer,step,gas))
        }
        try { await createFile(journal,hash+"\n") } catch(error) {
          if (error.code !== "EEXIST" || (await readFile(journal,"utf8")).trim() !== hash) throw error
        }
      }
      stage = "Confirming " + step.name + " deployment"
      const height = await client.runPromise(confirmed(hash,settings.deployer,step))
      if (step.name === "lobby") firstBlock = height
    }
    stage = "Auditing confirmed deployments"
    const report = await client.runPromise(audit(plan,fixture,firstBlock))
    return {...report,config:{...report.config,firstBlock}}
  } catch(error) {
    // A transport can attach its full endpoint, including the private signer path, to an error.
    if (error instanceof DeploymentInputError) throw error
    throw new DeploymentInputError(stage + ". " + usersafe(error))
  } finally {
    await signer?.dispose()
    await client.dispose()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(json(await command(process.argv.slice(2)))) }
  catch(error) { console.error(error.message); process.exitCode = 1 }
}
