import { Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { QuickJsRunner, Script } from "@smthrs/chain"
import { runAgentCommand } from "../.smithers/flows/arcade-command/definition.vibe"
import compiled from "./arcade-quickjs.wasm"
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core"
import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { validateCommand, commandCatalog } from "../src/commands/registry.ts"
import { BASE_RPC, publicBaseTransport } from "../src/wallet/base-rpc.vibe"
import { runUtility } from "../src/utilities/reports.vibe"
import { publicIndexer } from "../src/utilities/public-index.ts"
import { TOKENS } from "../src/utilities/registry.ts"
import { readExplorer } from "../src/explorer/reader.vibe"
import { GAME_COPY } from "../src/games.ts"
type Args=Record<string,string>
type Action={name:string;arguments:Args}
type Context={route?:string;wallet?:string;game?:string}
const personOnly=new Set(["wallet.create","wallet.import","wallet.restore","wallet.backup","wallet.export","wallet.connect","wallet.disconnect"])
const allowed=(id:string)=>!id.startsWith("native.")&&!personOnly.has(id)&&!/(?:^|\.)(?:backup|export|restore|import|seed|private|connect|disconnect)(?:$|[.-])/.test(id)
function record(v:unknown):Record<string,unknown>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Expected an object.");return v as Record<string,unknown>}
export function validateAgentAction(input:unknown):Action{
 const value=record(input)
 if(typeof value.name!=="string"||!allowed(value.name)||Object.keys(value).some(k=>k!=="name"&&k!=="arguments"))throw Error("This action is unavailable to the agent.")
 const verified=validateCommand(value.name,record(value.arguments??{}) as Args)
 return {name:verified.item.id,arguments:{...verified.args}}
}
function catalog(){
 return commandCatalog().filter(i=>allowed(i.id)).map(i=>({name:i.id,description:i.description,mode:i.mode,fields:i.fields.map(f=>({name:f.key,choices:f.options.map(o=>o.value),initial:f.initial,hint:f.placeholder}))}))
}
const schema={type:"object",additionalProperties:false}
export const arcadeAgentTools=[
 {name:"arcade_catalog",description:"Discover arcade commands and their named string arguments.",inputSchema:{...schema,properties:{}}},
 {name:"arcade_run",description:"Read Base or prepare an arcade action. For device actions, include the returned action in your reply for the player. For wallet-specific public reads pass an account or use the paired turn's shared address.",inputSchema:{...schema,properties:{name:{type:"string"},arguments:{type:"object",additionalProperties:{type:"string"}},account:{type:"string"}},required:["name"]}},
 {name:"run",description:"Smithers Code Mode. Use await ctx.call('arcade_catalog',{}) or await ctx.call('arcade_run',{name,arguments}) and return done(value). No signing.",inputSchema:{...schema,properties:{code:{type:"string",maxLength:8192}},required:["code"]}}
]
async function perform(input:unknown,context:Context){
 const value=record(input)
 const action=validateAgentAction({name:value.name,arguments:value.arguments??{}})
 const account=value.account
 return Effect.runPromise(runAgentCommand(action,args=>readOrPrepare(args,account,context),crypto.randomUUID()))
}
async function readOrPrepare(action:Action,account:unknown,context:Context){
 const id=action.name
 const wallet=account??context.wallet??null
 if(wallet!==null && (typeof wallet!=="string"||!/^0x[\da-fA-F]{40}$/.test(wallet)))throw Error("Enter a valid public Base address.")
 if(id==="game.catalog")return {kind:"report",games:Object.entries(GAME_COPY).map(([id,g])=>({id,name:g.name,rule:g.rule})),action}
 if(id==="game.table"){
   let table:unknown=null
   if(context.game){try{table=JSON.parse(context.game)}catch{table=context.game}}
   return {kind:"state",table,action}
 }
 if(id==="wallet.status")return {kind:"state",account:wallet,chain:"Base",action}
 if(!id.startsWith("utility.")&&id!=="explorer.lookup" && id!=="wallet.refresh")return {kind:"device",action}
 const http=Layer.merge(FetchHttpClient.layer,Layer.succeed(HttpClient.TracerPropagationEnabled,false))
 const runtime=ManagedRuntime.make(Layer.merge(VoltaireAbiCodecLive,Layer.provideMerge(publicBaseTransport(BASE_RPC),http)))
 try{
   if(id==="explorer.lookup")return {kind:"report",report:await runtime.runPromise(readExplorer(action.arguments.query??"").pipe(Effect.timeout("30 seconds"))),action}
   const utility=id==="wallet.refresh"?"portfolio":id.slice(8)
   const outcome=await runtime.runPromise(runUtility(utility,{
     account:wallet as string|null,values:action.arguments,memory:new Map(),now:Math.floor(Date.now()/1000),
     indexer:publicIndexer(p=>runtime.runPromise(p),TOKENS),
     link:(name,fields)=>"https://games.tevm.sh/#/apps/"+encodeURIComponent(name)+"?"+new URLSearchParams(fields).toString()
   }).pipe(Effect.timeout("30 seconds")))
   return {kind:outcome.call?"review":"report",report:outcome.report,action}
 }finally{await runtime.dispose()}
}
export async function callArcadeAgentTool(tool:string,args:unknown,context:Context={}):Promise<unknown>{
 if(tool==="arcade_catalog")return catalog()
 if(tool==="arcade_run")return perform(args,context)
 const code=record(args).code
 if(tool!=="run"||typeof code!=="string"||code.length>8192)throw Error("Invalid code-mode request.")
 const load=()=>newQuickJSWASMModuleFromVariant(newVariant(variant,{wasmModule:compiled}))
 const runner=await Effect.runPromise(QuickJsRunner.make({steps:384,memoryBytes:2*1024*1024},load))
 let calls=0
 const result=await Effect.runPromise(runner.run(Script.make(code),request=>Effect.tryPromise(async()=>{
   if(++calls>6)throw Error("Six tool calls are allowed per script.")
   if(request.name==="arcade_catalog")return catalog()
   if(request.name==="arcade_run")return perform(request.payload,context)
   throw Error("Unrecognized arcade capability.")
 })).pipe(Effect.timeout("45 seconds")))
 if(result._tag!=="Done")throw Error("Return done(value) from the script.")
 return result.value
}
