import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { ConversationError, routeConversation } from "../worker/conversation-http.ts"
import { handleConversationMcp } from "../worker/conversation-mcp.ts"
import routing from "../deploy/domain/vercel.json" with {type:"json"}
import { startWorker } from "./worker.mjs"

const token = () => randomBytes(32).toString("base64url")
const challenge = verifier => createHash("sha256").update(verifier).digest("base64url")

// The complete release bundle and actual Cloudflare SQLite Durable Objects run under workerd.
test("hosted conversations require PKCE, explicit code consent and a live turn lease", async t => {
  const base = await startWorker(t,{rpc:"http://127.0.0.1:8545"})
  const site="https://games.tevm.sh", edge=routing.rewrites[0].destination
  assert.equal((await routeConversation(new Request(new URL("/api/conversations",edge),{method:"OPTIONS",headers:{origin:site}}))).headers.get("access-control-allow-origin"),site)
  const owner=token(), outsider=token()
  const rpc = async (path,body,credential,extra={}) => {
    const response=await fetch(new URL(path,base),{method:body===undefined?"GET":"POST",headers:{...(body===undefined?{}:{"Content-Type":"application/json"}),...(credential?{authorization:"Bearer "+credential}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body)})
    return {status:response.status,headers:response.headers,body:await response.json()}
  }
  const made=await rpc("conversations",{},owner)
  assert.equal(made.status,200)
  const {id,mcpUrl}=made.body, path="conversations/"+id
  assert.equal((await rpc("conversations",{},owner)).body.id,id)
  assert.equal((await rpc(path,undefined,outsider)).status,401)
  assert.equal((await rpc(path+"/turns",{},null)).status,401)
  assert.equal((await rpc(path+"/turns",{id:"x",text:"x"},owner,{"Content-Type":"text/plain"})).status,415)
  assert.equal((await rpc(path+"/turns",{id:"x",text:"x"},owner,{origin:"https://external.example"})).status,403)
  for (const origin of ["tevm-game://local","null"]) {
    const preflight=await fetch(mcpUrl,{method:"OPTIONS",headers:{origin,"access-control-request-method":"POST","access-control-request-headers":"authorization,content-type"}})
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get("access-control-allow-origin"),origin)
    assert.equal(preflight.headers.get("access-control-allow-credentials"),null)
    assert.equal((await rpc(path,undefined,owner,{origin})).headers.get("access-control-allow-origin"),origin)
  }
  assert.equal((await rpc(path+"/turns",{id:"large",text:"x".repeat(25000)},owner)).status,413)
  const verifier=token(), name="Independent agent"
  async function start() {
    const ref=(await rpc(path+"/pair",{},owner)).body.attachRef
    const claimed=await rpc("attach/start",{attachRef:ref,codeChallenge:challenge(verifier),agentName:name})
    assert.equal(claimed.status,200);assert.match(claimed.body.pairingCode,/^\d{6}$/)
    return {attachRef:ref,...claimed.body}
  }
  const consent=(p,code)=>rpc(path+"/consent",{requestId:p.requestId,approve:true,pairingCode:code},owner)
  const exchange=(p,codeVerifier=verifier)=>rpc("attach/exchange",{attachRef:p.attachRef,requestId:p.requestId,codeVerifier})
  const first=await start()
  const pending=(await rpc(path,undefined,owner)).body
  assert.deepEqual(Object.keys(pending.pairing).sort(),["agentName","expiresAt","fingerprint","requestId"])
  assert.equal((await exchange(first)).status,409)
  assert.equal((await exchange(first,token())).status,403)
  for(let n=0;n<5;n++)assert.equal((await consent(first,"bad")).status,403)
  assert.equal((await consent(first,first.pairingCode)).status,409)
  const rerolled=await start()
  assert.equal((await rpc(path+"/consent",{requestId:rerolled.requestId,approve:false},owner)).status,200)
  assert.equal((await exchange(rerolled)).status,404)
  const next=await start();assert.equal((await consent(next,next.pairingCode)).status,200)
  const grant=await exchange(next);assert.equal(grant.status,200)
  assert.ok(grant.body.expiresAt > Date.now()+7*60*60*1000 && grant.body.expiresAt <= Date.now()+8*60*60*1000)
  const agent=grant.body.agentToken
  assert.equal(grant.body.mcpUrl,mcpUrl);assert.equal((await exchange(next)).status,404)
  assert.equal((await rpc(path+"/turns",{id:"agent-write",text:"forged"},agent)).status,401)
  assert.equal((await rpc(mcpUrl,{jsonrpc:"2.0",id:1,method:"ping"},owner)).status,401)
  const mcp=(method,params={},credential=agent)=>rpc(mcpUrl,{jsonrpc:"2.0",id:1,method,params},credential)
  const call=async(name,args={},credential=agent)=>{
    const out=await mcp("tools/call",{name,arguments:args},credential)
    assert.equal(out.status,200);return out.body.result
  }
  assert.equal((await mcp("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"fixture",version:"1"}})).body.result.protocolVersion,"2025-06-18")
  const tools=(await mcp("tools/list")).body.result.tools.map(t=>t.name)
  for(const name of ["conversation_read","conversation_next","conversation_renew","conversation_respond","arcade_catalog","arcade_run","run"])assert.ok(tools.includes(name),name)
  assert.equal((await call("conversation_next")).structuredContent.turn,null)
  const sample={id:randomUUID(),text:"What game is this?",context:{route:"/games/takeaway",game:'{"kind":"takeaway"}',wallet:"0x"+"12".repeat(20)}}
  const sent=await rpc(path+"/turns",sample,owner);assert.equal(sent.status,200)
  assert.deepEqual((await rpc(path+"/turns",sample,owner)).body,sent.body)
  assert.equal((await rpc(path+"/turns",{...sample,text:"different"},owner)).status,409)
  assert.equal((await rpc(path+"/turns",{...sample,id:"secrets",context:{privateKey:"not a supported field"}},owner)).status,400)
  const claims=await Promise.all([call("conversation_next"),call("conversation_next")]);const claimed=claims.map(x=>x.structuredContent).filter(x=>x.turn)
  assert.equal(claimed.length,1);const claim=claimed[0]
  assert.deepEqual(claim.turn.context,sample.context);assert.equal(claim.turn.status,"working")
  const lease={turnId:sample.id,lease:claim.lease}
  assert.equal((await call("conversation_renew",lease)).isError,false)
  assert.equal((await call("conversation_respond",{...lease,lease:token(),text:"wrong"})).isError,true)
  assert.equal((await call("conversation_respond",{...lease,text:"a",actions:[{name:"wallet.export",arguments:{}}]})).isError,true)
  assert.equal((await call("arcade_run",{name:"wallet.status",arguments:{}})).structuredContent.account,sample.context.wallet)
  assert.equal((await call("arcade_run",{name:"game.catalog",arguments:{}})).structuredContent.kind,"report")
  const codeMode=await call("run",{code:"const s = await ctx.call('arcade_run',{name:'wallet.status',arguments:{}}); return done({ account: s.account })"})
  assert.equal(codeMode.isError,false,JSON.stringify(codeMode.content));assert.equal(codeMode.structuredContent.account,sample.context.wallet)
  const reply={...lease,text:"Takeaway is open.",actions:[{name:"game.catalog",arguments:{}}]}
  const answer=await call("conversation_respond",reply)
  assert.equal(answer.isError,false);assert.deepEqual((await call("conversation_respond",reply)).structuredContent,answer.structuredContent)
  assert.equal((await call("conversation_respond",{...reply,text:"replace"})).isError,true)
  assert.equal((await call("arcade_run",{name:"wallet.status",arguments:{}})).structuredContent.account,null)
  const snapshot=(await rpc(path,undefined,owner)).body
  assert.equal(snapshot.turns[0].reply.text,reply.text);assert.equal(snapshot.turns[0].status,"answered");assert.equal(snapshot.agent.name,name)
  assert.equal((await rpc(path+"/cancel",{id:sample.id},owner)).status,409)
  await rpc(path+"/turns",{id:"cancelled",text:"Drop this"},owner)
  const cancelled=(await call("conversation_next")).structuredContent
  assert.equal((await rpc(path+"/cancel",{id:"cancelled"},owner)).body.turn.status,"cancelled")
  assert.equal((await call("conversation_respond",{turnId:"cancelled",lease:cancelled.lease,text:"late"})).isError,true)
  await rpc(path+"/turns",{id:"revoked",text:"Change agents",context:{route:"/games/takeaway",game:"plain text table summary"}},owner)
  assert.equal((await call("conversation_next")).structuredContent.turn.id,"revoked")
  assert.equal((await call("arcade_run",{name:"game.table",arguments:{}})).structuredContent.table,"plain text table summary")
  await rpc(path+"/revoke",{},owner)
  assert.equal((await mcp("ping")).status,401)
  const revoked=(await rpc(path,undefined,owner)).body
  assert.equal(revoked.agent,null);assert.equal(revoked.pairing,null);assert.equal(revoked.turns.at(-1).status,"pending")
  // Mid-flight 401/429 errors must propagate out of MCP rather than collapsing into HTTP 200 isError.
  await assert.rejects(
    handleConversationMcp({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"conversation_read",arguments:{}}},[],async()=>{throw new ConversationError(401,"Agent credential required")}),
    err=>err instanceof ConversationError && err.status===401
  )
  await assert.rejects(
    handleConversationMcp({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"conversation_read",arguments:{}}},[],async()=>{throw new ConversationError(429,"Request limit reached; retry later")}),
    err=>err instanceof ConversationError && err.status===429
  )
})


test("a lost owner response can be retried after the Worker process restarts", async t => {
  const storage = await mkdtemp(join(tmpdir(),"arcade-conversation-restart-"))
  t.after(()=>rm(storage,{recursive:true,force:true}))
  const headers={Authorization:"Bearer "+token(),"Content-Type":"application/json"}
  const turn={id:randomUUID(),text:"Recover after restart"}
  let id
  for(const stage of ["create and stop", "restart and retry"]) await t.test(stage,async phase=>{
    const api=await startWorker(phase,{rpc:"http://127.0.0.1:8545"},storage)
    const post=async(path,body)=>{
      const response=await fetch(new URL(path,api),{method:"POST",headers,body:JSON.stringify(body)})
      assert.equal(response.status,200);return response.json()
    }
    const session=await post("conversations",{})
    if(id)assert.equal(session.id,id)
    id=session.id
    const prior=await (await fetch(new URL("conversations/"+id,api),{headers})).json()
    assert.equal(prior.turns.length,stage==="create and stop"?0:1)
    assert.equal((await post("conversations/"+id+"/turns",turn)).turn.id,turn.id)
    const result=await (await fetch(new URL("conversations/"+id,api),{headers})).json()
    assert.deepEqual(result.turns.map(t=>t.id),[turn.id])
  })
})

// workerd's outbound service points only to this loopback adapter; it forwards public JSON-RPC reads.
test("hosted MCP reads the real Base USDC contract through its production runtime", {skip:!process.env.ARCADE_CONVERSATION_BASE_RPC}, async t=>{
  const {createServer}=await import("node:http")
  const {once}=await import("node:events")
  const {execFile}=await import("node:child_process")
  const {promisify}=await import("node:util")
  const {fileURLToPath}=await import("node:url")
  const seen=new Set()
  const proxy=createServer(async(req,res)=>{
    try {
      let body="";for await(const chunk of req){body+=chunk;if(body.length>24000)throw Error("Request too large")}
      const message=JSON.parse(body)
      if(req.method!=="POST" || !["eth_chainId","eth_getCode","eth_call","eth_getBlockByNumber"].includes(message.method))throw Error("Only public token reads allowed")
      seen.add(message.method)
      const upstream=await fetch(process.env.ARCADE_CONVERSATION_BASE_RPC,{method:"POST",headers:{"Content-Type":"application/json"},body,signal:AbortSignal.timeout(10000)})
      res.writeHead(upstream.status,{"Content-Type":"application/json"});res.end(await upstream.text())
    } catch {res.writeHead(400);res.end("Read unavailable")}
  }).listen(0,"127.0.0.1")
  await once(proxy,"listening");t.after(()=>new Promise(resolve=>proxy.close(resolve)))
  const api=await startWorker(t,{rpc:"http://127.0.0.1:"+proxy.address().port})
  const result=await promisify(execFile)(process.execPath,[fileURLToPath(new URL("./hosted-conversation.mjs",import.meta.url)),api.origin],{timeout:60000})
  assert.match(result.stdout,/real USDC lookup/);assert.match(result.stdout,/Revoked/)
  assert.ok(seen.has("eth_call"));assert.ok(seen.has("eth_getCode"))
})
