import assert from "node:assert/strict"
import { createHash, randomBytes, randomUUID } from "node:crypto"

/** Exercise a deployed arcade with a new synthetic conversation. Public reads only; revoke the test grant on exit. */
const origin = new URL(process.argv[2]).origin
const owner = randomBytes(32).toString("base64url")
const verifier = randomBytes(32).toString("base64url")
const tokenAddress = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
const rpc = async (path, body, bearer) => {
  const response = await fetch(new URL(path,origin), {method:body === undefined ? "GET" : "POST",headers:{
    ...(body === undefined ? {} : {"Content-Type":"application/json"}), ...(bearer ? {Authorization:"Bearer " + bearer} : {})
  },body:body === undefined ? undefined : JSON.stringify(body),signal:AbortSignal.timeout(55000)})
  if (!response.ok) throw Error(`Arcade returned HTTP ${response.status} for ${new URL(path,origin).pathname.split("/").at(-1)}`)
  return response.json()
}
const create = await rpc("/api/conversations",{},owner)
const base = "/api/conversations/" + create.id
const endpoint = new URL(create.mcpUrl)
assert.equal(endpoint.origin,origin,"configure the canonical public site or direct preview endpoint")
try {
  const {attachRef} = await rpc(base+"/pair",{},owner)
  const {requestId,pairingCode}=await rpc("/api/attach/start",{attachRef,codeChallenge:createHash("sha256").update(verifier).digest("base64url"),agentName:"Arcade release verification"})
  await rpc(base+"/consent",{requestId,pairingCode,approve:true},owner)
  const {agentToken,mcpUrl}=await rpc("/api/attach/exchange",{attachRef,requestId,codeVerifier:verifier})
  assert.equal(mcpUrl,endpoint.href)
  let seq=0
  const mcp=(method,params={})=>rpc(endpoint.href,{jsonrpc:"2.0",id:++seq,method,params},agentToken)
  const tool=async(name,args={})=>{
    const {result}=await mcp("tools/call",{name,arguments:args})
    assert.equal(result?.isError,false,name+" failed: "+(result?.content?.[0]?.text ?? "no tool result").slice(0,200))
    return result.structuredContent
  }
  await mcp("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"arcade-release-test",version:"1"}})
  const descriptors=(await mcp("tools/list")).result.tools.map(t=>t.name)
  for(const name of ["run","arcade_run","conversation_next","conversation_respond"])assert.ok(descriptors.includes(name))
  const turnId=randomUUID()
  await rpc(base+"/turns",{id:turnId,text:"Release verification: read the Circle USDC contract on Base.",context:{route:"/apps/tokens"}},owner)
  const {turn,lease}=await tool("conversation_next")
  assert.equal(turn.id,turnId)
  const result=await tool("arcade_run",{name:"utility.tokens",arguments:{query:tokenAddress}})
  assert.ok(result.report.rows.some(row=>row.label==="Symbol" && row.value==="USDC"))
  assert.ok(result.report.rows.some(row=>row.label==="Decimals" && row.value==="6"))
  const code=await tool("run",{code:"const game = await ctx.call('arcade_run', {name:'game.catalog', arguments:{}}); return done({ count:game.games.length })"})
  assert.ok(code.count>=2)
  await tool("conversation_respond",{turnId,lease,text:"Base reports USDC with six decimals.",actions:[{name:"utility.tokens",arguments:{query:tokenAddress}}]})
  const snapshot=await rpc(base,undefined,owner)
  assert.equal(snapshot.turns[0].status,"answered")
  assert.equal(snapshot.turns[0].reply.actions[0].arguments.query,tokenAddress)
  console.log(`Verified ${origin}: authenticated MCP, real USDC lookup, Smithers Code Mode and a durable reply.`)
} finally {
  await rpc(base+"/revoke",{},owner)
  const final=await rpc(base,undefined,owner)
  assert.equal(final.agent,null)
  console.log("Revoked the synthetic release grant.")
}
