// This catalog is safe to import in a browser, the native webview and the MCP host.
import { utilities } from "../utilities/catalog.ts"
import { forms, type FieldSpec } from "../utilities/forms.ts"

export type CommandArgs = Readonly<Record<string,string>>
export interface ArcadeCommand {
  id:string
  label:string
  description:string
  group:string
  fields:readonly FieldSpec[]
  offline:boolean
  mode:"read"|"review"|"action"|"navigate"
}
export interface CommandResult {
  kind:"report"|"state"|"navigation"|"review"
  title:string
  data?:unknown
  route?:string
  confirmation?:{ticket:string;label:string}
}
const field = (key:string,label:string,placeholder="",initial="",options:readonly string[]=[]):FieldSpec => ({
  key,label,placeholder,initial,hint:"",kind:options.length ? "choice":"text",options:options.map(value=>({value,label:value}))
})
const game=field("game","Game","","lines",["lines","takeaway","volley"])
const opponent=field("opponent","Opponent","","self",["self","computer"])
const paidGame=field("game","Game","","lines",["lines","takeaway"])
const lobby=field("lobby","Table ID","0x…")
const proof=field("proof","Settlement","","trust",["trust","zk"])
const items:ArcadeCommand[]=utilities.map(u=>({
  id:"utility."+u.id,label:u.name,description:u.description,group:u.category,
  fields:forms[u.id]!.fields,offline:false,mode:["send","wrap","unwrap","revoke"].includes(u.id)?"review":"read"
}))
function add(id:string,label:string,description:string,group:string,mode:ArcadeCommand["mode"],offline:boolean,fields:readonly FieldSpec[]=[]) {
  items.push({id,label,description,group,mode,offline,fields})
}
add("navigate.home","Wallet home","Open the wallet and app library.","Navigate","navigate",true)
add("navigate.games","Explore games","Find games and tables.","Navigate","navigate",true)
add("navigate.explorer","Base block explorer","Open the Base block explorer.","Navigate","navigate",true)
add("arcade.theme","Change theme","Cycle the arcade appearance.","Settings","action",true)
add("wallet.status","Wallet status","Read the connected account, network and cached balances.","Wallet","read",true)
add("wallet.connect","Connect wallet","Choose a wallet to connect.","Wallet","review",true,[field("provider","Wallet provider","Default wallet")])
add("wallet.refresh","Refresh wallet","Read current wallet balances.","Wallet","read",false)
add("wallet.disconnect","Disconnect wallet","Disconnect the account from this arcade.","Wallet","review",true)
add("explorer.lookup","Find block or transaction","Read a block, transaction or address on Base.","Explorer","read",false,[field("query","Block, hash or address","Latest blocks")])
add("explorer.replay","Replay a transaction","Execute a Base transaction locally in Tevm.","Explorer","read",false,[field("hash","Transaction hash","0x…")])
add("game.catalog","Game catalog","List built-in and published games.","Games","read",true)
add("game.create","Create a game","Open the Zig game authoring and MCP setup.","Games","navigate",true)
add("game.authored","Open authored game","Open a game by its WASM content hash.","Games","navigate",true,[field("id","Game module hash","0x…")])
add("game.invite","Play a friend","Open a free table and get its invitation link. No account or wallet.","Games","action",false,[game])
add("game.practice","Play local practice","Start a game on this device. Move for both seats or play the computer.","Games","action",true,[game,opponent])
add("game.table","Current table","Read the board, moves and available turns.","Games","read",true)
add("game.move","Play a move","Enter a legal move from the current table.","Games","action",true,[field("move","Move byte","0–24 for Volley, 0–8 for Lines, 1–3 for Takeaway")])
add("game.restart","Restart practice","Start over at this local table.","Games","review",true)
add("game.leave","Leave table","Return to the game catalog.","Games","review",true)
add("game.lobbies","Open lobbies","Read the available Base tables.","Games","read",false)
add("game.open","Open a paid table","Review the fee for a table on Base.","Games","review",false,[paidGame,proof])
add("game.join","Join a table","Review the fee for joining a Base lobby.","Games","review",false,[lobby])
add("game.seats","Recover my seats","Look up seats for the connected wallet.","Games","review",false)
add("game.resume","Resume a seat","Open a recovered table.","Games","action",false,[lobby])
add("game.refund","Refund seat","Review a refundable seat in My tables.","Games","review",false,[lobby])
add("game.withdraw","Withdraw credit","Review available Base credit in My tables.","Games","review",false)
export const commandCatalog = ():readonly ArcadeCommand[] => items
export function commandById(id:string) {return items.find(item=>item.id===id)}
export function commandMatches(query:string):readonly ArcadeCommand[] {
  const words=query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const match=items.filter(item=>words.every(word=>[item.id,item.label,item.group,item.description].join(" ").toLowerCase().includes(word)))
  const q=query.trim().toLowerCase()
  const score=(item:ArcadeCommand)=>!q ? 0 : item.id===q||item.label.toLowerCase()===q ? 3 : item.label.toLowerCase().startsWith(q) ? 2 : 0
  return match.sort((a,b)=>score(b)-score(a))
}
/** What Enter does in the command search: open the highlighted command, or ask the agent when no command matches. */
export type SearchEnter=
  | {readonly kind:"command";readonly id:string;readonly args:CommandArgs}
  | {readonly kind:"ask";readonly text:string}
  | {readonly kind:"none"}
export function searchEnter(query:string,picks:readonly {readonly id:string}[],selected:number):SearchEnter {
  const text=query.trim(), picked=picks[selected]
  if(text.startsWith("/") && (/\s/.test(text) || picks.some(p=>p.id===resolveCommandName(text.slice(1))))) {
    const {name,arguments:args}=parseSlash(text)
    return {kind:"command",id:name,args}
  }
  if(picked) return {kind:"command",id:picked.id,args:{}}
  // A question leaves the device, so it needs a list with nothing highlighted.
  return text && !text.startsWith("/") ? {kind:"ask",text} : {kind:"none"}
}
export function validateCommand(id:string,args:CommandArgs={}) {
  const item=commandById(id)
  if(!item) throw new Error("Unknown arcade command.")
  if(!args || typeof args!=="object" || Array.isArray(args) || Object.keys(args).length>12) throw new Error("Invalid command fields.")
  const accepted=new Map(item.fields.map(f=>[f.key,f]))
  const result:Record<string,string>={}
  for(const [key,value] of Object.entries(args)) {
    const f=accepted.get(key)
    if(!f || typeof value!=="string" || value.length>(id==="game.authored-move" && key==="data"?2050:240) || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Invalid field: "+key)
    const trimmed=value.trim()
    if(f.kind==="choice" && !f.options.some(option=>option.value===trimmed)) throw new Error("Choose a listed "+f.label.toLowerCase()+".")
    result[key]=trimmed
  }
  return {item,args:Object.fromEntries(item.fields.map(f=>[f.key,result[f.key]??f.initial]))}
}


export function formatSlash(name:string,args:CommandArgs={}):string {
  validateCommand(name,args)
  return "/"+name+Object.entries(args).map(([key,value])=>" "+key+"="+JSON.stringify(value)).join("")
}
const aliases:Readonly<Record<string,string>>={
  ...Object.fromEntries(utilities.map(utility=>[utility.id,"utility."+utility.id])),
  explorer:"explorer.lookup",replay:"explorer.replay",play:"game.practice",invite:"game.invite",move:"game.move",table:"game.table",
  games:"game.catalog",create:"game.create",authored:"game.authored",restart:"game.restart",leave:"game.leave",
  lobbies:"game.lobbies",join:"game.join",open:"game.open",seats:"game.seats",resume:"game.resume",refund:"game.refund",
  withdraw:"game.withdraw",wallet:"wallet.status",connect:"wallet.connect",disconnect:"wallet.disconnect",theme:"arcade.theme",
  home:"navigate.home","authored-move":"game.authored-move","authored-state":"game.authored-state"
}
export const resolveCommandName=(text:string)=>Object.hasOwn(aliases,text)?aliases[text]!:text
/** A named choice matches its listed value in any letter case. Other values pass through unchanged. */
function namedValue(f:FieldSpec|undefined,value:string):string {
  if(f?.kind!=="choice" || f.options.some(option=>option.value===value)) return value
  const wanted=value.trim().toLowerCase()
  return f.options.find(option=>option.value.toLowerCase()===wanted)?.value ?? value
}
/** Quoting, positionals and key=value share the same registry validation as the forms. */
export function parseSlash(text:string):{name:string;arguments:Record<string,string>} {
  if(text.length>3000) throw new Error("Command too long.")
  const first=/^\/([a-z][a-z.\-]+)(?=\s|$)/.exec(text.trim())
  if(!first) throw new Error("Start with / and a command name.")
  const name=resolveCommandName(first[1]!)
  const item=commandById(name)
  if(!item) throw new Error("Unknown arcade command.")
  let rest=text.trim().slice(first[0].length).trim()
  const args:Record<string,string>=Object.create(null), values:string[]=[]
  while(rest) {
    const part=/^(?:([a-zA-Z][a-zA-Z0-9]*)=)?(("(?:[^"\\]|\\.)*")|[^\s"]+)(?=\s|$)/.exec(rest)
    if(!part) throw new Error("Check the command arguments and quotation marks.")
    const key=part[1]
    let value:string
    if(part[3]) {
      try { value=JSON.parse(part[3]) } catch { throw new Error("Check the command arguments and quotation marks.") }
    } else value=part[2]!
    if(key){if(Object.hasOwn(args,key)) throw new Error("Duplicate field: "+key);args[key]=namedValue(item.fields.find(f=>f.key===key),value)}
    else values.push(value)
    rest=rest.slice(part[0].length).trim()
  }
  if(values.length) {
    let order=item.fields.map(f=>f.key)
    if(name==="utility.request") {
      order=["amount","to"]
      if(values[1]?.toUpperCase()==="USDC") values.splice(1,1)
    }
    if(name==="utility.send" && /^[0-9.]+$/.test(values[0]!)) {
      order=["amount","asset","to"]
      if(values[2]?.toLowerCase()==="to") values.splice(2,1)
    }
    if(name==="utility.swap" && /^[0-9.]+$/.test(values[0]!)) {order=["amount","from","to"];if(values[2]?.toLowerCase()==="to")values.splice(2,1)}
    order=order.filter(key=>!Object.hasOwn(args,key))
    if(values.length>order.length) throw new Error("Too many arguments for "+item.label+".")
    values.forEach((v,i)=>{const key=order[i]!; const f=item.fields.find(f=>f.key===key);args[key]=f?.kind==="choice"?v.toLowerCase():v})
  }
  validateCommand(name,args)
  return {name,arguments:{...args}}
}
for(const [id,label] of Object.entries({wallet:"Show native wallet",create:"Create native wallet",import:"Import native wallet",restore:"Restore native wallet",backup:"Back up native wallet",balances:"Native wallet balances",copy:"Copy native address",receive:"Receive in native wallet",send:"Send from native wallet"})) {
  add("native."+id,label,"Open in the signed Mac app.","Mac wallet","review",id!=="balances")
}
add("game.authored-state","Authored game state","Read the local practice state and result.","Games","read",true)
add("game.authored-move","Play authored move","Play a move in the current authored practice game.","Games","action",true,[field("seat","Seat","","0",["0","1"]),field("data","Move bytes","0x…")])
