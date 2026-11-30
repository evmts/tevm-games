// A deterministic ACP client fixture exercises an actual stdio MCP server, real Base,
// and a multi-protocol turn without consuming a person's model subscription.
import {createInterface} from "node:readline"
import {spawn} from "node:child_process"
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...m})+"\n")
let server
for await(const line of createInterface({input:process.stdin})){
 const msg=JSON.parse(line)
 if(msg.method==="initialize")send({id:msg.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}})
 if(msg.method==="session/new"){server=msg.params.mcpServers[0];send({id:msg.id,result:{sessionId:"arcade-e2e"}})}
 if(msg.method==="session/prompt"){
   const child=spawn(server.command,server.args,{stdio:["pipe","pipe","ignore"]})
   const replies=createInterface({input:child.stdout})[Symbol.asyncIterator]()
   const tool=async(method,params)=>{
     child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method,params})+"\n")
     const msg=JSON.parse((await replies.next()).value);if(msg.error)throw Error(msg.error.message);return msg.result
   }
   await tool("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"fixture",version:"1"}})
   const names=(await tool("tools/list",{})).tools.map(x=>x.name)
   if(names.includes("conversation_respond")||!names.includes("run"))throw Error("Unexpected model tools")
   const code='return done(await ctx.call("arcade_run",{name:"explorer.lookup",arguments:{query:"45000000"}}))'
   const result=await tool("tools/call",{name:"run",arguments:{code}})
   child.stdin.end()
   if(result.isError)throw Error(result.content[0].text)
   const report=result.structuredContent
   const hash=report.report?.subtitle
   if(!/^0x[0-9a-fA-F]{64}$/.test(hash))throw Error("Explorer hash unavailable")
   const text=JSON.stringify({text:"The Base block hash is "+hash,actions:[report.action]})
   send({method:"session/update",params:{sessionId:"arcade-e2e",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}})
   send({id:msg.id,result:{stopReason:"end_turn"}})
 }
}
