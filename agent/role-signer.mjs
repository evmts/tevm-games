// Private Mac companion. Nothing in the web app or Worker imports this module.
import { createServer } from "node:http"
import { randomBytes } from "node:crypto"
import { execFile } from "node:child_process"
import { open, lstat, readFile, unlink } from "node:fs/promises"
import { constants } from "node:fs"
import { once } from "node:events"
import { homedir } from "node:os"
import { join, isAbsolute } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpTransport, getTransactionCount, sendRawTransaction } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { decrypt } from "@tevm/voltaire/Keystore"
import { SignerFromPrivateKey } from "voltaire-effect/signer"
import { HttpTransportFetch } from "voltaire-effect/transport"
import { SignerRefusal, checkNetwork, prepareRoleTransaction, signApproved } from "../network/roleSigner.vibe"

const execute = promisify(execFile)
const MAX_BODY = 300_000
const defaultDirectory = () => join(homedir(),".tevm-games","operations")
class Denied extends Error {}
function check(condition,message) { if (!condition) throw new Denied(message) }
async function atStage(message,action) {
  try { return await action() }
  catch (cause) {
    if (cause instanceof Denied || cause instanceof SignerRefusal) throw cause
    throw new Denied(message)
  }
}
async function privateEntry(path,kind) {
  const entry = await lstat(path)
  check(entry.uid===process.getuid() && (entry.mode&0o077)===0 && (kind==="directory" ? entry.isDirectory() : entry.isFile()),"Unsafe local signer permissions.")
}
async function privateJson(path) {
  const fd = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const meta = await fd.stat()
    check(meta.isFile() && meta.uid===process.getuid() && (meta.mode&0o077)===0 && meta.size<=1_000_000,"Unsafe signer file.")
    return JSON.parse(await fd.readFile("utf8"))
  } finally { await fd.close() }
}
const address = value=>typeof value==="string" && /^0x[0-9a-f]{40}$/i.test(value) && !/^0x0{40}$/.test(value)
const decimal = value=>typeof value==="string" && /^[1-9][0-9]{0,18}$/.test(value)
const isRole = role=>role==="hub" || role==="deployer"

function policyFor({role,account,lobby,approvals=[],gasCap,gasPriceCap}) {
  check(isRole(role) && address(account),"Invalid signer role or account.")
  if (role==="hub") check(address(lobby) && approvals.length===0,"Hub policy needs exactly one lobby.")
  else {
    check(lobby===undefined && Array.isArray(approvals) && approvals.length>0 && approvals.length<=32,"Deployment approvals required.")
    check(approvals.every(a=>a && typeof a.nonce==="string" && /^(0|[1-9][0-9]{0,15})$/.test(a.nonce) && /^0x[0-9a-f]{64}$/.test(a.initCodeHash)),"Invalid constructor approval.")
    check(new Set(approvals.map(a=>a.nonce)).size===approvals.length,"Duplicate approved nonce.")
  }
  const units = gasCap ?? (role==="hub" ? "2000000" : "7000000")
  const price = gasPriceCap ?? "5000000000"
  check(decimal(units) && BigInt(units)<=16_777_216n && decimal(price),"Invalid gas caps.")
  return {role, account:account.toLowerCase(), lobby:lobby?.toLowerCase(), approvals:approvals.map(a=>({...a})), gasCap:BigInt(units),gasPriceCap:BigInt(price)}
}

// The OS helper receives exactly one role. Its stderr and any child error (which can include
// captured output) are never logged or propagated. No key/password is put in the environment.
async function unlock(directory,helper,role) {
  let stdout
  try {
    await privateEntry(helper,"file")
    const keyfile = await privateJson(join(directory,role+".json"))
    const result = await execute(helper,[role],{encoding:"buffer",timeout:15000,maxBuffer:8192,env:{PATH:"/usr/bin:/bin",HOME:homedir()},stdio:["ignore","pipe","pipe"]})
    stdout = result.stdout
    const password = stdout.toString("utf8").replace(/\r?\n$/,"")
    check(password.length>0 && !/[\r\n\x00]/.test(password),"Invalid password.")
    return decrypt(keyfile,password)
  } catch { throw new Denied("Wallet unlock failed.") }
  finally { stdout?.fill(0) }
}

export async function startSigner({role,account,rpc,lobby,approvals,gasCap,gasPriceCap,directory=defaultDirectory(),passwordBinary=join(directory,"wallet-password")}) {
  const policy = policyFor({role,account,lobby,approvals,gasCap,gasPriceCap})
  await privateEntry(directory,"directory")
  check(isAbsolute(passwordBinary),"The wallet helper must be an absolute path.")
  const upstream = new URL(rpc)
  check(upstream.protocol==="https:" || (upstream.protocol==="http:" && upstream.hostname==="127.0.0.1"),"Use HTTPS or a local Anvil upstream.")
  const transport = HttpTransport(rpc).pipe(Layer.provide(FetchHttpClient.layer))
  const chain = ManagedRuntime.make(Layer.merge(transport,VoltaireAbiCodecLive))
  const network = ()=>atStage("Upstream chain or hub validation failed.",()=>chain.runPromise(checkNetwork(policy)))
  try { await network() } catch { await chain.dispose(); throw new Error("Signer upstream or configured account mismatch.") }
  const path = "/"+randomBytes(32).toString("hex")
  let busy = false
  const dispatch = async (method,params)=>{
    if (method==="eth_chainId" || method==="eth_accounts") {
      check(params.length===0,"Unexpected parameters.")
      await network()
      return method==="eth_chainId" ? "0x2105" : [policy.account]
    }
    if (method==="eth_getTransactionCount") {
      check(params.length===2 && typeof params[0]==="string" && params[0].toLowerCase()===policy.account && ["latest","pending"].includes(params[1]),"Invalid nonce request.")
      await network()
      return "0x"+(await chain.runPromise(getTransactionCount(policy.account,params[1]))).toString(16)
    }
    check(method==="eth_sendTransaction" && params.length===1 && params[0]!==null && typeof params[0]==="object" && !Array.isArray(params[0]),"RPC method not permitted.")
    check(!busy,"Signer is busy.")
    busy = true
    try {
      const tx = await atStage("Transaction validation or gas estimation failed.",()=>chain.runPromise(prepareRoleTransaction(policy,params[0])))
      const key = await unlock(directory,passwordBinary,role)
      let signed
      try {
        const layer = SignerFromPrivateKey(key).pipe(Layer.provide(HttpTransportFetch({url:rpc,retry:false})))
        signed = await atStage("Local signing failed.",()=>Effect.runPromise(signApproved(policy.account,tx).pipe(Effect.provide(layer))))
      } finally { key.fill(0) }
      try { return await chain.runPromise(sendRawTransaction(signed)) }
      catch (error) {
        // Report only fixed diagnostic categories. An RPC error can contain the signed bytes.
        const reason = String(error?.message ?? "").toLowerCase()
        const category = ["insufficient funds","nonce too low","nonce too high","underpriced","gas too low","gas too high","intrinsic gas","base fee","invalid sender","signature","rlp","decode","invalid chain"].find(text=>reason.includes(text))
        throw new Denied("Upstream broadcast failed"+(category ? " ("+category+")" : "")+".")
      }
    } finally { busy=false }
  }

  const server = createServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:4096},async (req,res)=>{
    res.setHeader("cache-control","no-store")
    if (req.headers.host!=="127.0.0.1:"+server.address().port || req.url!==path || req.method!=="POST" || req.headers.origin!==undefined ||
        req.headers["sec-fetch-site"]!==undefined || req.headers["content-type"]?.split(";")[0]!=="application/json") {
      res.writeHead(403).end()
      return
    }
    let id = null
    try {
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size+=chunk.length
        if (size>MAX_BODY) {res.writeHead(413).end();return}
        parts.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(parts).toString())
      check(body?.jsonrpc==="2.0" && typeof body.method==="string" && Array.isArray(body.params ?? []) && Number.isSafeInteger(body.id),"Invalid JSON-RPC request.")
      id=body.id
      const result=await dispatch(body.method,body.params ?? [])
      res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({jsonrpc:"2.0",id,result}))
    } catch (error) {
      // Both key helper failures and upstream rejection errors may carry sensitive values.
      res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32000,message:error instanceof Denied || error instanceof SignerRefusal ? error.message : "Signer refused the request."}}))
    }
  })
  server.listen(0,"127.0.0.1")
  try { await once(server,"listening") } catch { await chain.dispose(); throw new Error("Signer cannot bind loopback.") }
  return {
    url:"http://127.0.0.1:"+server.address().port+path,
    async close() { await new Promise(resolve=>server.close(resolve));await chain.dispose() }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [role,...extra] = process.argv.slice(2)
    check(isRole(role) && extra.length===0,"Usage: role-signer.mjs hub|deployer")
    const directory = defaultDirectory()
    await privateEntry(directory,"directory")
    const policy = await privateJson(join(directory,role+"-policy.json"))
    const gateway = await startSigner({...policy,role,directory})
    const endpoint = join(directory,role+"-rpc")
    let handle
    try {
      handle = await open(endpoint,"wx",0o600)
      await handle.writeFile(gateway.url+"\n")
    } catch { await gateway.close(); throw new Error("Cannot create the private signer endpoint file.") }
    finally { await handle?.close() }
    const stop = async ()=>{ await gateway.close(); if ((await readFile(endpoint,"utf8")).trim()===gateway.url) await unlink(endpoint) }
    process.once("SIGTERM",stop);process.once("SIGINT",stop)
  } catch { console.error("Signer startup failed. Check the private role policy, upstream, permissions and endpoint file.");process.exitCode=1 }
}
