import { formatSlash } from "./registry.ts"
declare const __ARCADE_COMPANION_SHA256__:string
async function playerContext(){
  const rawRoute=location.hash.split("?")[0]?.slice(0,100) || "#/"
  const route=/^(?:#?\/)?[a-zA-Z0-9/_:-]*$/.test(rawRoute) ? rawRoute : "#/"
  const context:{route:string;wallet?:string;game?:string}={route}
  try {
    const {walletSnapshot}=await import("../wallet/browser.ts")
    const wallet=walletSnapshot().address
    if(wallet)context.wallet=wallet
    if(route.startsWith("#/games")){
      const {arcade}=await import("../runtime.ts")
      const table=arcade().snapshot().table
      if(table){
        const game=JSON.stringify({game:table.game,mode:table.mode,phase:table.phase,cells:table.cells,remaining:table.remaining,options:table.options,seat:table.seat})
        if(game.length<=1000)context.game=game
      }
    }
  } catch { /* No active game or connected account on this surface. */ }
  return context
}
export type ChatAction = {command:string;name:string;arguments:Record<string,string>}
export type ChatTurn = {id:string;text:string;answer:string;status:string;actions:ChatAction[]}
export type ChatView = {
  turns:ChatTurn[]; phase:"unpaired"|"pairing"|"claimed"|"paired"; reference:string
  client:string;attachCommand:string;chatId:string;error:string;busy:boolean
}
type Identity = {id:string;owner:string;unregistered?:boolean}
type Remote = {
  agent:{name?:string;agentName?:string}|null
  pairing:{requestId:string;agentName:string;expiresAt:number}|null
  turns:{id:string;text:string;status?:string;reply:null|{text:string;actions?:Omit<ChatAction,"command">[]}}[]
}
const prefix=location.protocol==="tevm-game:" ? "https://games.tevm.sh" : ""
const storageKey="tevm.arcade.conversation.v1"
const outboxKey=(id:string)=>storageKey+".pending."+id
const attachKey=(id:string)=>storageKey+".pair."+id
const listeners=new Set<()=>void>()
const empty:ChatView={turns:[],phase:"unpaired",reference:"",client:"",attachCommand:"",chatId:"",error:"",busy:false}
let view:ChatView={...empty}
let requestId=""
let queue:Promise<unknown>=Promise.resolve()
let timer:ReturnType<typeof setTimeout>|undefined
let creating:Promise<Identity>|undefined
function identity():Identity|null{
  const saved=localStorage.getItem(storageKey)
  if(!saved)return null
  try {
    const record=JSON.parse(saved) as Partial<Identity>|null
    if(!record||typeof record.id!=="string"||!record.id||typeof record.owner!=="string"||!record.owner)return null
    return record as Identity
  } catch { return null }
}
function publish(next:Partial<ChatView>){view={...view,...next}; for(const listener of listeners)listener()}
function textOf(error:unknown){return error instanceof Error?error.message:"The arcade could not reach your agent."}
function serial<T>(work:()=>Promise<T>):Promise<T>{
  const result=queue.then(work,work)
  queue=result.catch(()=>{})
  return result
}
async function request<T>(path:string,owner:string,body?:unknown):Promise<T>{
  const response=await fetch(prefix+path,{method:body===undefined?"GET":"POST",headers:{authorization:"Bearer "+owner,...(body===undefined?{}:{"content-type":"application/json"})},
    body:body===undefined?undefined:JSON.stringify(body),credentials:"omit",cache:"no-store",signal:AbortSignal.timeout(18000)})
  const data=await response.json().catch(()=>({}))
  if(!response.ok)throw Object.assign(Error(typeof data.error==="string"?data.error:data.error?.message??"Arcade connection failed ("+response.status+")."),{status:response.status})
  return data
}
async function getOrCreate():Promise<Identity>{
  const saved=identity()
  if(saved)return saved
  creating??=(async()=>{
    const create=async()=>{
      const existing=identity()
      if(existing)return existing
      const owner=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")
      const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode("arcade.conversation.id.v1:"+owner))
      const id=Array.from(new Uint8Array(digest).slice(0,16),v=>v.toString(16).padStart(2,"0")).join("")
      const result={id,owner,unregistered:true}
      localStorage.setItem(storageKey,JSON.stringify(result))
      return result
    }
    return navigator.locks? navigator.locks.request(storageKey,create):create()
  })().finally(()=>{creating=undefined})
  return creating
}
const route=(auth:Identity,path="")=>"/api/conversations/"+encodeURIComponent(auth.id)+path
/** A message this device has not delivered. `failed` is why the arcade will never accept it. */
type Unsent = {id:string;text:string;failed?:string}
const unsentTurn=(t:Unsent):ChatTurn=>({id:t.id,text:t.text,answer:"",status:t.failed?"failed: "+t.failed:"queued",actions:[]})
function pending(id:string):Unsent[]{
  try {
    const parsed=JSON.parse(localStorage.getItem(outboxKey(id))??"[]")
    return Array.isArray(parsed)?parsed:[]
  } catch { return [] }
}
function savePending(id:string,turns:Unsent[]){localStorage.setItem(outboxKey(id),JSON.stringify(turns))}
function pairing(id:string):{attachRef:string;expiresAt:number}|null{
  try {
    const saved=JSON.parse(localStorage.getItem(attachKey(id))??"null")
    return saved && new Date(saved.expiresAt).getTime()>Date.now()?saved:null
  } catch { return null }
}
function connectionCommand(reference:string){
  // The downloadable file is ordinary Node.js; it prompts for the locally installed agent.
  return "curl -fsSLo base-arcade-agent.mjs https://games.tevm.sh/downloads/base-arcade-agent.mjs && echo '"+__ARCADE_COMPANION_SHA256__+"  base-arcade-agent.mjs' | shasum -a 256 -c - && node base-arcade-agent.mjs pair "+reference
}
async function register(auth:Identity){
  if(!auth.unregistered)return
  const remote=await request<{id:string}>("/api/conversations",auth.owner,{})
  if(remote.id!==auth.id)throw Error("The arcade returned an unexpected conversation.")
  auth.unregistered=false
  localStorage.setItem(storageKey,JSON.stringify(auth))
}
async function sync(){
  const auth=identity()
  if(!auth)return
  const waiting=pending(auth.id)
  if(waiting.length){
    const unseen=waiting.filter(t=>!view.turns.some(existing=>existing.id===t.id))
    if(unseen.length)publish({turns:[...view.turns,...unseen.map(unsentTurn)]})
  }
  if(!navigator.onLine)return
  await register(auth)
  let blocked:unknown
  for(const turn of waiting.filter(t=>!t.failed)){
    try { await request(route(auth,"/turns"),auth.owner,turn) }
    catch(error){
      const {status}=error as {status?:number}
      if(!status)throw error
      // Invalid content or a full conversation is refused for good. Anything else may pass later, in order.
      if(![400,409,413].includes(status)){blocked=error;break}
      savePending(auth.id,pending(auth.id).map(x=>x.id===turn.id?{...x,failed:textOf(error)}:x))
      continue
    }
    savePending(auth.id,pending(auth.id).filter(x=>x.id!==turn.id))
  }
  const data=await request<Remote>(route(auth),auth.owner)
  const unsent=pending(auth.id).filter(t=>!data.turns.some(sent=>sent.id===t.id))
  const ref=pairing(auth.id)?.attachRef??""
  requestId=data.pairing?.requestId??""
  if(data.agent)localStorage.removeItem(attachKey(auth.id))
  publish({chatId:auth.id,phase:data.agent?"paired":requestId?"claimed":ref?"pairing":"unpaired",
    client:data.agent?.name??data.agent?.agentName??data.pairing?.agentName??"",reference:data.agent?"":ref,
    attachCommand:ref&&!data.agent?connectionCommand(ref):"",error:"",
    turns:[...data.turns.map(t=>({id:t.id,text:t.text,answer:t.reply?.text??"",status:t.reply?"answered":t.status??"pending",
      actions:(t.reply?.actions??[]).flatMap(a=>{try{return [{...a,command:formatSlash(a.name,a.arguments)}]}catch{return []}})})),...unsent.map(unsentTurn)]})
  if(blocked)throw blocked
}
function schedule(){
  clearTimeout(timer)
  if(!listeners.size || document.hidden || !navigator.onLine || !identity())return
  const active=view.phase==="pairing"||view.phase==="claimed"||view.turns.some(t=>["queued","pending","working"].includes(t.status))
  timer=setTimeout(()=>{void refresh()},active?1500:10000)
}
async function refresh(){await serial(sync).catch(e=>publish({error:textOf(e)}));schedule()}
async function operation(work:(a:Identity)=>Promise<void>){
  publish({busy:true,error:""})
  try {await serial(async()=>{const a=await getOrCreate();await work(a);await sync()})}
  catch(e){publish({error:textOf(e)});throw e}
  finally{publish({busy:false});schedule()}
}
export const arcadeChat={
 snapshot:()=>view,
 subscribe(callback:()=>void){listeners.add(callback);schedule();return ()=>{listeners.delete(callback);schedule()}},
 open:refresh,refresh,
 async send(text:string){
   text=text.trim()
   if(!text || text.length>4000)throw Error("Enter a message of up to 4,000 characters.")
   await serial(async()=>{
     const a=await getOrCreate()
     const turn={id:crypto.randomUUID(),text,context:await playerContext()}
     const rows=pending(a.id)
     if(rows.length>=30)throw Error("Reconnect before sending more messages.")
     savePending(a.id,[...rows,turn])
     publish({turns:[...view.turns,{...turn,answer:"",status:"queued",actions:[]}]})
   })
   void refresh()
 },
 async pair(){await operation(async a=>{
   await register(a)
   const ref=await request<{attachRef:string;expiresAt:number}>(route(a,"/pair"),a.owner,{})
   localStorage.setItem(attachKey(a.id),JSON.stringify(ref))
 })},
 async approve(code:string){if(!/^\d{6}$/.test(code))throw Error("Enter the six digits displayed by your agent.")
   await operation(async a=>{await request(route(a,"/consent"),a.owner,{requestId,approve:true,pairingCode:code})})},
 async revoke(){await operation(async a=>{await request(route(a,"/revoke"),a.owner,{});localStorage.removeItem(attachKey(a.id))})},
 async cancel(id:string){await operation(async a=>{
   const saved=pending(a.id)
   if(saved.some(row=>row.id===id)){savePending(a.id,saved.filter(row=>row.id!==id));publish({turns:view.turns.filter(row=>row.id!==id)});return}
   await request(route(a,"/cancel"),a.owner,{id})
 })}
}
document.addEventListener("visibilitychange",()=>{if(!document.hidden&&listeners.size)void refresh()})
window.addEventListener("online",()=>{if(listeners.size)void refresh()})
