import {BrowserHost} from "@effect/ui/html"
import {Effect,Exit,Scope} from "effect"
import {commandMatches,resolveCommandName,formatSlash,parseSlash,validateCommand,type ArcadeCommand,type CommandArgs} from "./registry.ts"
import {nativeArcade} from "../home/native.ts"
import {Palette,Msg,initial,type Screen} from "./CommandView.vibe"
import "./palette.css"

function reportLines(data:unknown):{label:string;value:string}[] {
  if(data===undefined || data===null) return []
  const lines:{label:string;value:string}[]=[]
  const walk=(value:unknown,label:string,depth:number)=>{
    if(lines.length>=80 || depth>6) return
    if(value===null || value===undefined || value==="") return
    if(typeof value!=="object") {lines.push({label,value:String(value)});return}
    if(Array.isArray(value)) {value.forEach((v,i)=>walk(v,label+" "+(i+1),depth+1));return}
    const obj=value as Record<string,unknown>
    if(typeof obj.label==="string" && typeof obj.value==="string") {lines.push({label:obj.label,value:obj.value});return}
    if(typeof obj.name==="string" && obj.cell && typeof obj.cell==="object" && "value" in obj.cell) {lines.push({label:obj.name,value:String(obj.cell.value)});return}
    for(const [k,v] of Object.entries(obj)) {
      if(["pick","tone","href","target","permalink","pages","handoffs","ticket","review"].includes(k)) continue
      walk(v,depth===0 || Array.isArray(value)?k:label+" · "+k,depth+1)
    }
  }
  walk(data,"Result",0)
  return lines
}

export async function mountCommands():Promise<()=>void> {
  const launcher=document.createElement("button")
  launcher.type="button";launcher.className="ac-trigger";launcher.setAttribute("aria-label","Open commands")
  launcher.setAttribute("aria-haspopup","dialog")
  launcher.append("Commands")
  const kbd=document.createElement("kbd");kbd.textContent=/Mac|iPhone|iPad/.test(navigator.platform)?"⌘ K":"Ctrl K";launcher.append(kbd)
  const dialog=document.createElement("dialog")
  dialog.id="arcade-commands";dialog.setAttribute("aria-labelledby","ac-title")
  const host=document.createElement("div");dialog.append(host);document.body.append(launcher,dialog)
  const scope=Scope.makeUnsafe()
  const ui=await Effect.runPromise(Scope.provide(scope)(BrowserHost.mountEffect(Palette,{},host,{head:false})))
  let screen:Screen={...initial}, current:ArcadeCommand|undefined, args:Record<string,string>={}
  let previous:HTMLElement|null=null, run=0, chat:typeof import("./conversation.ts")["arcadeChat"]|undefined
  let unsubscribe:(()=>void)|undefined
  let suggestions:{name:string;arguments:CommandArgs}[]=[]
  let disposed=false,keyboardPick=false,moveTicket="",sending=false
  const clearTicket=()=>{if(moveTicket){moveTicket="";void import("./execute.ts").then(x=>x.clearMoveReview())}}
  const draw=(patch:Partial<Screen>={})=>{screen={...screen,...patch};if(!disposed)ui.send(Msg.Changed({screen}))}
  const focus=(selector:string)=>requestAnimationFrame(()=>{if(dialog.open) dialog.querySelector<HTMLElement>(selector)?.focus()})
  const searchTerm=(query:string)=>query.startsWith("/")?resolveCommandName(query.slice(1).split(/\s/)[0]??""):query
  const find=(query="",selected=0)=>{
    const picks=commandMatches(searchTerm(query)).filter(p=>!p.id.startsWith("native.")||nativeArcade)
    draw({tab:"find",query,connected:navigator.onLine,picks,selected:Math.min(selected,Math.max(picks.length-1,0)),error:"",busy:false})
  }
  const open=()=>{
    if(dialog.open) return
    previous=document.activeElement instanceof HTMLElement?document.activeElement:null
    dialog.showModal();find();focus("#arcade-command-search")
  }
  const close=()=>{if(dialog.open)dialog.close()}
  const onClose=()=>{run++;clearTicket();if(previous?.isConnected)previous.focus();else launcher.focus();previous=null}
  const fail=(error:unknown)=>draw({error:error instanceof Error?error.message:String(error),busy:false})
  const setCommand=(id:string,values:CommandArgs={})=>{
    const {item,args:validated}=validateCommand(id,values)
    clearTicket();current=item;args={...validated}
    draw({tab:"edit",title:item.label,mode:item.mode,fields:item.fields.map(f=>({...f,value:args[f.key]??""})),lines:[],error:"",busy:false,
      target:item.id.startsWith("native.")&&nativeArcade?"tevm-arcade://"+item.id.slice(7):"",route:""})
    focus("[data-field], [data-ac-form=run] button, [data-ac-form=run] a")
  }
  const go=(href:string)=>{close();location.assign(href)}
  async function execute() {
    if(!current||screen.busy)return
    const item=current,ticket=++run
    draw({busy:true,error:""})
    try {
      const {runArcadeCommand}=await import("./execute.ts")
      const result=await runArcadeCommand(item.id,args,{origin:"person"})
      if(!dialog.open||ticket!==run)return
      if(result.kind==="navigation" && result.route) {go(result.route);return}
      moveTicket=result.confirmation?.ticket??""
      draw({tab:"result",confirmLabel:result.confirmation?.label??"",title:result.title,mode:result.kind,route:result.route??"",lines:reportLines(result.data),busy:false})
      focus("#ac-result-title")
    } catch(e){if(ticket===run && dialog.open)fail(e)}
  }
  const syncChat=()=>{
    if(!chat)return
    const view=chat.snapshot()
    suggestions=[]
    draw({phase:view.phase,client:view.client,attach:view.attachCommand,chatBusy:view.busy,chatError:view.error,
      turns:view.turns.map(t=>({...t,actions:t.actions.flatMap(a=>{
        try {
          const s=a as {name?:string;arguments?:CommandArgs;command:string}
          const candidate=s.name?{name:s.name,arguments:s.arguments??{}}:parseSlash(s.command)
          validateCommand(candidate.name,candidate.arguments)
          const i=suggestions.push(candidate)-1
          return [{name:formatSlash(candidate.name,candidate.arguments),index:String(i)}]
        }catch{return []}
      })}))})
  }
  const showChat=async(message="")=>{
    ++run;draw({tab:"chat",error:"",busy:false})
    try {
      chat??=(await import("./conversation.ts")).arcadeChat
      if(disposed)return
      unsubscribe??=chat.subscribe(syncChat)
      syncChat()
      if(message.trim()) await chat.send(message.trim())
      else await chat.open()
      syncChat()
    }catch(e){fail(e)}
  }
  const onInput=(event:Event)=>{
    const el=event.target
    if(!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement))return
    if(el.id==="arcade-command-search" && event.type==="input" && screen.tab==="find") {keyboardPick=false;find(el.value)}
    if(el.dataset.field) args[el.dataset.field]=el.value
  }
  const pickSearch=(picked?:string)=>{
    if(picked && (!screen.query.startsWith("/") || searchTerm(screen.query)!==picked)) return setCommand(picked)
    if(screen.query.startsWith("/") && (/\s/.test(screen.query.trim()) || screen.picks.some(p=>p.id===resolveCommandName(screen.query.slice(1))))) {
      const parsed=parseSlash(screen.query);setCommand(parsed.name,parsed.arguments)
    }else if(!screen.query.startsWith("/") && screen.query.trim() && !keyboardPick &&
      !screen.picks.some(p=>p.label.toLowerCase()===screen.query.trim().toLowerCase() || p.id===screen.query.trim().toLowerCase())) {
      void showChat(screen.query)
    }else if(screen.picks[screen.selected]) setCommand(screen.picks[screen.selected]!.id)
  }
  const onKey=(event:KeyboardEvent)=>{
    if(event.isComposing || event.repeat)return
    if((event.metaKey || event.ctrlKey)&&!event.shiftKey&&!event.altKey && event.key.toLowerCase()==="k"){
      event.preventDefault();if(dialog.open)close();else open();return
    }
    if(!dialog.open)return
    if(event.key==="Escape"){event.preventDefault();close();return}
    if(screen.tab!=="find" || !(event.target instanceof HTMLElement) || event.target.id!=="arcade-command-search")return
    if(["ArrowDown","ArrowUp","Home","End"].includes(event.key)) {
      event.preventDefault()
      const n=screen.picks.length
      if(n){keyboardPick=true;const next=event.key==="Home"?0:event.key==="End"?n-1:(screen.selected+(event.key==="ArrowDown"?1:-1)+n)%n
        draw({selected:next});requestAnimationFrame(()=>dialog.querySelector("#ac-option-"+next)?.scrollIntoView({block:"nearest"}))}
    }
    if(event.key==="Enter"){event.preventDefault();try{pickSearch()}catch(e){fail(e)}}
  }
  async function click(event:MouseEvent) {
    if(event.target===dialog){close();return}
    const target=event.target instanceof Element?event.target.closest<HTMLElement>("[data-ac],[data-pick],[data-cancel],[data-suggestion]"):null
    if(!target)return
    try {
      if(target.dataset.pick) return pickSearch(target.dataset.pick)
      if(target.dataset.suggestion!==undefined) {const action=suggestions[Number(target.dataset.suggestion)];if(action) setCommand(action.name,action.arguments);return}
      if(target.dataset.cancel) {await chat?.cancel(target.dataset.cancel);return}
      switch(target.dataset.ac) {
        case "close":case "follow":close();break
        case "find":++run;clearTicket();find();focus("#arcade-command-search");break
        case "chat":clearTicket();await showChat();break
        case "confirm-move":{
          if(!event.isTrusted || !moveTicket || screen.busy) return
          const ticket=moveTicket,epoch=++run
          moveTicket="";draw({busy:true,confirmLabel:"",error:""})
          const {confirmReviewedMove}=await import("./execute.ts")
          const result=await confirmReviewedMove(ticket,event)
          if(dialog.open && epoch===run)draw({busy:false,title:result.title,route:"",lines:reportLines(result.data)})
          break
        }
        case "ask":await showChat(screen.query);break
        case "pair":await chat?.pair();break
        case "copy-pair":if(screen.attach) await navigator.clipboard.writeText(screen.attach);break
        case "revoke":await chat?.revoke();break
        case "refresh-chat":await showChat();break
      }
    }catch(e){fail(e)}
  }
  async function submit(event:SubmitEvent) {
    const form=event.target
    if(!(form instanceof HTMLFormElement))return
    event.preventDefault()
    const data=new FormData(form)
    try {
      switch(form.dataset.acForm) {
        case "run":
          for(const f of current?.fields??[]) args[f.key]=String(data.get(f.key)??"")
          await execute();break
        case "send":{
          const field=form.elements.namedItem("message")
          if(sending || !(field instanceof HTMLTextAreaElement)) return
          const draft=field.value
          if(!draft.trim()) return
          if(!chat) throw new Error("Open the conversation first.")
          sending=true
          try {
            await chat.send(draft.trim())
            if(field.value===draft) field.value=""
          }finally{sending=false}
          break
        }
        case "approve":{
          const code=String(data.get("code")??"");if(!/^\d{6}$/.test(code)) throw new Error("Enter the six digits displayed by your agent.")
          await chat?.approve(code);form.reset();break
        }
      }
    }catch(e){fail(e)}
  }
  const onConnection=()=>screen.tab==="find"?find(screen.query,screen.selected):draw({connected:navigator.onLine})
  const routeOpen=()=>{
    if(location.hash==="#/commands"){open();return}
    if(location.hash.startsWith("#/games/commands?")){
      open()
      try {
        const text=new URLSearchParams(location.hash.split("?")[1]).get("command")??""
        const {name,arguments:values}=parseSlash(text)
        if(!name.startsWith("game."))throw new Error("Choose a game command.")
        setCommand(name,values)
      }catch(e){fail(e)}
    }
  }
  const requested=()=>open()
  launcher.addEventListener("click",open);dialog.addEventListener("close",onClose);dialog.addEventListener("input",onInput);dialog.addEventListener("change",onInput)
  dialog.addEventListener("submit",submit);dialog.addEventListener("click",click);window.addEventListener("keydown",onKey)
  window.addEventListener("arcade:commands",requested);window.addEventListener("hashchange",routeOpen);window.addEventListener("online",onConnection);window.addEventListener("offline",onConnection)
  routeOpen()
  return ()=>{disposed=true;unsubscribe?.();++run;close();launcher.remove();dialog.remove();window.removeEventListener("keydown",onKey);window.removeEventListener("arcade:commands",requested);window.removeEventListener("hashchange",routeOpen);window.removeEventListener("online",onConnection);window.removeEventListener("offline",onConnection);void Effect.runPromise(Scope.close(scope,Exit.void))}
}
