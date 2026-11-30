import assert from "node:assert/strict"
import test from "node:test"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { createServer as httpServer } from "node:http"
import { createServer } from "node:net"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AbiCodec, Transport, getBlockByNumber, readContract, sendTransaction, waitForTransactionReceipt } from "@tevm/effect"
import { command, loadFixture, runtime } from "../scripts/deploy-base.mjs"
import { parseConfig } from "../network/config.vibe"
import { makeCatalog, makeLobbyWatch, readGame, verifyOpening } from "../network/lobby.vibe"
import abi from "../generated/lobby.json" with { type:"json" }

const emptyHash = "0x"+"00".repeat(32)

async function rehearse(t, fork) {
  const reservation = createServer().listen(0,"127.0.0.1")
  await once(reservation,"listening")
  const port = reservation.address().port
  await new Promise(done=>reservation.close(done))
  const rpc = "http://127.0.0.1:" + port
  const args = ["--host","127.0.0.1","--port",String(port),"--chain-id","8453"]
  if (fork) {
    // Base froze the v5 route. Its last known-good historical block remains reproducible.
    // A new proof route must work at a safe head unless the caller explicitly pins an archive block.
    let height = process.env.ARCADE_BASE_FORK_BLOCK
    if (!height && (await loadFixture()).proof.startsWith("0xa4594c59")) height = "45000000"
    if (!height) {
      const archive = runtime(fork)
      try { height = BigInt((await archive.runPromise(getBlockByNumber("safe"))).number).toString() }
      finally { await archive.dispose() }
    }
    args.push("--fork-url",fork,"--fork-block-number",height)
  }
  const proc = spawn(process.env.ANVIL || "anvil",args,{stdio:["ignore","pipe","pipe"]})
  t.after(()=>proc.kill())
  await new Promise((done,reject)=>{
    proc.once("error",reject)
    proc.once("exit",code=>reject(Error("Local Anvil exited "+code)))
    proc.stdout.on("data",chunk=>{if (String(chunk).includes("Listening on")) done()})
  })
  const client = runtime(rpc)
  t.after(()=>client.dispose())
  const call = (method,params=[]) => client.runPromise(Transport.use(service=>service.request(method,params)))
  const accounts = await call("eth_accounts")
  const settings = {rpc,deployer:accounts[6],hub:accounts[2],recipient:accounts[4],
    trustFee:"5",zkFee:"10",joinWindow:"3600",settleWindow:"7200",zk:Boolean(fork)}
  const dir = await mkdtemp(join(tmpdir(),"arcade-base-deploy-"))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const settingsFile = join(dir,"settings.json"), planFile = join(dir,"deploy.json")
  await writeFile(settingsFile,JSON.stringify(settings))
  const localCommand = (args, env={}) => command(args,env,async recipient => assert.equal(recipient,settings.recipient))
  const planned = await localCommand(["plan",settingsFile,planFile])
  assert.equal(planned.steps.length, fork ? 4 : 3)
  const plan = JSON.parse(await readFile(planFile,"utf8"))
  const startNonce = Number(await call("eth_getTransactionCount",[settings.deployer,"latest"]))
  const privateRequests = []
  let drop = true
  const signing = httpServer(async (req,res)=>{
    let incoming = ""
    for await (const chunk of req) incoming += chunk
    const {method,params,id} = JSON.parse(incoming)
    res.setHeader("content-type","application/json")
    privateRequests.push(method)
    try {
      if (!["eth_chainId","eth_accounts","eth_sendTransaction"].includes(method)) throw Error("unexpected private method")
      if (method === "eth_sendTransaction") {
        const [tx] = params
        const step = plan.steps[Number(BigInt(tx.nonce))-startNonce]
        assert.equal(tx.from.toLowerCase(),settings.deployer)
        assert.equal(tx.data,step.data)
        assert.ok(Object.keys(tx).every(key=>["from","data","value","nonce","gas"].includes(key)))
        assert.equal(BigInt(tx.value),0n)
      }
      const result = method === "eth_accounts" ? [settings.deployer] : await call(method,params)
      if (method === "eth_sendTransaction") {
        await call("anvil_mine",["0x50"])
        if (drop) { drop=false; throw Error("test lost response after transaction mined") }
      }
      res.end(JSON.stringify({jsonrpc:"2.0",id,result}))
    } catch { res.end(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32603,message:"signing RPC failed"}})) }
  }).listen(0,"127.0.0.1")
  await once(signing,"listening")
  t.after(()=>signing.close())
  const env = {ARCADE_DEPLOY_RPC:"http://127.0.0.1:"+signing.address().port}
  await assert.rejects(localCommand(["apply",planFile],env))
  assert.equal(Number(await call("eth_getTransactionCount",[settings.deployer,"latest"])),startNonce+1)
  const report = await localCommand(["apply",planFile],env)
  assert.equal(report.config.lobby,plan.steps.at(-1).address)
  assert.ok(report.config.firstBlock > plan.startBlock)
  assert.equal((await localCommand(["verify",planFile])).config.firstBlock,report.config.firstBlock)
  assert.equal((await localCommand(["apply",planFile],env)).config.lobby,report.config.lobby)
  assert.equal(privateRequests.filter(m=>m==="eth_sendTransaction").length,plan.steps.length)
  const config = await client.runPromise(parseConfig(report.config))
  const read = (name,args=[]) => client.runPromise(readContract({address:config.lobby,abi,functionName:name,args}))
  assert.equal(await read("hub"),settings.hub)
  assert.equal(await read("payoutRecipient"),settings.recipient)
  const mode = fork ? 1 : 0
  const fee = await read("quote",[mode])
  const tx = async (from,name,args) => {
    const data = await client.runPromise(AbiCodec.use(codec=>codec.encodeFunctionData(abi,name,args)))
    const hash = await client.runPromise(sendTransaction({from,to:config.lobby,data,value:fee,gas:1500000n}))
    await call("anvil_mine",["0x50"])
    assert.equal((await client.runPromise(waitForTransactionReceipt(hash))).status,"0x1")
  }
  await tx(accounts[0],"create",[config.rules.lines,emptyHash,mode,0])
  await tx(accounts[1],"join",[1])
  const opened = await client.runPromise(verifyOpening(config,await client.runPromise(makeLobbyWatch(config).refresh()),1n,makeCatalog(config)))
  assert.equal(opened.opening.rulesHash,report.publications.lines.moduleHash)
  assert.equal(opened.opening.openingHash,(await client.runPromise(readGame(config,1n,"safe"))).openingHash)
  t.diagnostic("Confirmed " + plan.steps.length + " local deployments, immutable payout, both quotes and opening "+opened.opening.openingHash)
}

test("deployment recovers a lost signing response and verifies the paid TrustMeBro opening", {timeout:90000}, t=>rehearse(t))
const fork = process.env.ARCADE_BASE_FORK_RPC
test("four ZK deployments on a local Base fork with the real canonical gateway", {timeout:240000,skip:!fork}, t=>rehearse(t,fork))
