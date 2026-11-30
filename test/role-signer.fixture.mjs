import assert from "node:assert/strict"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { request as http } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { Effect } from "effect"
import { Address } from "voltaire-effect/primitives"
import { encrypt } from "@tevm/voltaire/Keystore"
import { startSigner } from "../agent/role-signer.mjs"

// Use an isolated, disposable key directory and deterministic local keys that Anvil does not unlock.
export async function roleWallets(t,call,rpc) {
  const directory = await mkdtemp(join(tmpdir(),"tevm-role-wallets-"))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const accounts = {}
  for (const [index,role] of ["deployer","hub"].entries()) {
    const key = new Uint8Array(32)
    key[31] = index+17
    accounts[role] = Address.toHex(await Effect.runPromise(Address.fromPrivateKey(key))).toLowerCase()
    const password = randomBytes(32).toString("hex")
    const storage = await encrypt(key,password,{scryptN:4096})
    key.fill(0)
    await writeFile(join(directory,role+".json"),JSON.stringify(storage),{mode:0o600})
    await writeFile(join(directory,role+".test-password"),password,{mode:0o600})
    await call("anvil_setBalance",[accounts[role],"0xde0b6b3a7640000"])
  }
  const helper = join(directory,"wallet-password")
  await writeFile(helper,'#!/bin/sh\nset -eu\n[ "$#" = 1 ]\ncase "$1" in deployer|hub) ;; *) exit 1 ;; esac\ndir="$(dirname "$0")"\nprintf "%s\\n" "$1" >> "$dir/calls"\ncat "$dir/$1.test-password"\n',{mode:0o700})
  return {
    ...accounts,
    async start(role,settings) {
      const signer = await startSigner({directory,rpc,account:accounts[role],role,...settings})
      t.after(()=>signer.close())
      return signer
    },
    async unlocks() { return (await readFile(join(directory,"calls"),"utf8").catch(()=>"")).trim().split("\n").filter(Boolean) }
  }
}

export async function request(url,method,params=[],headers={}) {
  return new Promise((resolve,reject)=>{
    const req=http(url,{method:"POST",headers:{"content-type":"application/json",...headers}},res=>{
      const chunks=[]
      res.on("data",chunk=>chunks.push(chunk))
      res.once("end",()=>resolve(res.statusCode===200 ? JSON.parse(Buffer.concat(chunks).toString()) : {status:res.statusCode}))
    })
    req.once("error",reject)
    req.end(JSON.stringify({id:1,jsonrpc:"2.0",method,params}))
  })
}

export async function testBoundary(signer) {
  const denied = async (url,headers={})=>assert.equal((await request(url,"eth_accounts",[],headers)).status,403)
  await denied(signer.url,{origin:"https://example.invalid"})
  await denied(signer.url,{host:"example.invalid"})
  await denied(signer.url,{"sec-fetch-site":"same-origin"})
  await denied(new URL("/",signer.url))
  for (const method of ["eth_sign","eth_signTransaction","eth_sendRawTransaction","eth_signTypedData_v4","personal_sign"]) {
    assert.equal((await request(signer.url,method)).error.code,-32000)
  }
}
