import {formatSlash,validateCommand} from "./registry.ts"
import {GAME_COPY} from "../games.ts"
import {SYNC} from "../state/types.ts"
import {arcade} from "../runtime.ts"
import {nativeArcade,nativeIntent} from "../home/native.ts"
import type {ArcadeCommand,CommandArgs,CommandResult} from "./registry.ts"

const state=(title:string,data:unknown):CommandResult=>({kind:"state",title,data})
const navigate=(title:string,route:string):CommandResult=>({kind:"navigation",title,route})
const review=(title:string,route:string,data?:unknown):CommandResult=>({kind:"review",title,route,data})
const mainGames = () => !new URL(location.href).searchParams.has("game") && /^#\/games(?:\/|$)/.test(location.hash)
const cashId=/^8453:0x[0-9a-f]{40}:[1-9][0-9]*$/
const hash=/^0x[0-9a-fA-F]{64}$/
let stagedMove:{ticket:string;match:string;turn:number;move:number;seat:number|null}|null=null
export function clearMoveReview(){stagedMove=null}
/** Only the trusted confirmation control consumes a reviewed live turn. */
export async function confirmReviewedMove(ticket:string,gesture:MouseEvent):Promise<CommandResult> {
  const held=stagedMove
  stagedMove=null
  if(!held || ticket!==held.ticket || !gesture.isTrusted) throw new Error("Review this move again.")
  const store=arcade(),table=store.snapshot().table
  if(!table || table.mode!=="live" || table.matchId!==held.match || table.seat!==held.seat ||
      table.moves.length!==held.turn || !table.options.includes(held.move)) throw new Error("The table changed. Review the current turn.")
  await store.playMove(held.move)
  const next=store.snapshot().table
  if(!next || next.matchId!==held.match || next.error || next.moves.length<=held.turn) throw new Error(next?.error??"The move was not submitted.")
  return state("Live move", {match:next.matchId,move:next.moves[held.turn],status:next.status})
}
const authoredId=()=>new URL(location.href).searchParams.get("game")
const gameRoute=(hash:string)=>hash.startsWith("#") && authoredId() ? location.pathname+hash:hash
export async function execute(item:ArcadeCommand,args:CommandArgs,origin:"person"|"agent"):Promise<CommandResult> {
  const id=item.id
  if(id.startsWith("native.")) {
    if(!nativeArcade) throw new Error("This command requires the signed Mac app.")
    if(origin==="agent") throw new Error("Native wallet actions require a personal gesture.")
    return review(item.label,"tevm-arcade://"+id.slice(7))
  }
  if(!item.offline && !navigator.onLine) throw new Error("You’re offline. Connect to read Base or choose a local command.")
  if(id.startsWith("utility.")) {
    const key=id.slice(8)
    const params=new URLSearchParams(Object.entries(args).filter(([,v])=>v!==""))
    const route=gameRoute("#/apps/"+key+(params.size?"?"+params.toString():""))
    if(nativeArcade && (key==="receive" || item.mode==="review")) {
      const target=nativeIntent(key,args)
      if(target) return review(item.label,target)
    }
    if(item.mode==="review") return review("Review in "+item.label,route)
    const {utilitySession}=await import("../utilities/index.ts")
    const report=await utilitySession().run(key,args)
    const {ticket:_,...data}=report
    return {kind:"report",title:report.title,data,route}
  }
  if(id.startsWith("navigate.")) return navigate(item.label,gameRoute(id==="navigate.games"?"#/games":id==="navigate.explorer"?"#/explorer":"#/"))
  if(id==="explorer.lookup") {
    const query=args.query??""
    const {parseRoute}=await import("../explorer/route.ts")
    if(!parseRoute(query)) throw new Error("Enter a block number, transaction hash or address.")
    const {readExplorer}=await import("../explorer/reader.vibe")
    const {effectBaseRead}=await import("./reads.vibe")
    const data=await effectBaseRead(readExplorer(query),import.meta.env.VITE_BASE_RPC)
    return {kind:"report",title:data.title,data,route:gameRoute(data.permalink||"#/explorer")}
  }
  if(id==="explorer.replay") {
    if(!hash.test(args.hash??"")) throw new Error("Enter a 32-byte transaction hash.")
    const {replayBaseTransaction}=await import("../wallet/replay.ts")
    return state("Local Tevm replay",await replayBaseTransaction(args.hash!))
  }
  if(id.startsWith("wallet.")) {
    const w=await import("../wallet/browser.ts")
    if(origin==="agent" && item.mode!=="read") return review(item.label,gameRoute("#/"))
    if(id==="wallet.refresh") await w.refreshWallet()
    if(id==="wallet.connect") {
      const detected=w.discoverWallets()
      if(!args.provider && detected.length>1) return state("Choose a wallet provider",detected)
      await w.connectWallet(args.provider||undefined)
    }
    if(id==="wallet.disconnect") w.disconnectWallet()
    return state("Wallet status",w.walletSnapshot())
  }
  if(id==="arcade.theme") {
    if(origin==="agent") throw new Error("Change appearance on your device.")
    if(mainGames()) arcade().dispatch({...SYNC,kind:"cycle-theme"})
    else if(authoredId()) {
      const {browserPlatform:p}=await import("../platform.ts")
      const current=p.readStorage("arcade.theme")
      const theme=current==="light"?"dark":current==="dark"?"system":"light"
      p.writeStorage("arcade.theme",theme==="system"?null:theme)
      p.applyTheme(theme)
    } else {
      const {home}=await import("../home/store.ts")
      home().applyIntent({kind:"cycle-theme",id:""})
    }
    return state("Appearance",document.documentElement.dataset.theme??"system")
  }
  if(id==="game.catalog") {
    const {listAuthored}=await import("../localCatalog.ts")
    return state("Game catalog",{builtIn:GAME_COPY,authored:await listAuthored()})
  }
  if(id==="game.authored") {
    if(!hash.test(args.id??"")) throw new Error("Enter the game’s 32-byte WASM hash.")
    return navigate(item.label,"?game="+args.id!.toLowerCase())
  }
  if(id.startsWith("game.authored-") || (id==="game.restart" && authoredId())) {
    if(!authoredId()) throw new Error("Open an authored game first.")
    const {currentPractice}=await import("../authoredPractice.ts")
    const p=currentPractice()
    if(id==="game.restart") {
      if(origin==="agent") return review(item.label,location.href.split("#")[0]!)
      p.restart()
      window.dispatchEvent(new Event("arcade:authored-updated"))
    } else if(id==="game.authored-move") {
      if(origin==="agent") return review(item.label,location.href.split("#")[0]!)
      if(!/^0x(?:[0-9a-fA-F]{2}){0,1024}$/.test(args.data??"")) throw new Error("Enter hex move bytes.")
      await p.play(Number(args.seat),args.data!)
      window.dispatchEvent(new Event("arcade:authored-updated"))
    }
    const {config:_,...view}=p.view()
    return state("Authored practice",view)
  }
  if(id==="game.create") {
    if(mainGames()) arcade().dispatch({...SYNC,kind:"navigate",route:"create"})
    return navigate(item.label,gameRoute("#/games/create"))
  }
  if(id==="game.practice" && !mainGames()) return navigate("Play "+args.game,gameRoute("#/games/"+args.game+(args.opponent==="computer"?"/computer":"")))
  if(id==="game.lobbies" && !mainGames()) {
    const {networkPorts}=await import("../network.ts")
    return state("Open lobbies",await networkPorts().lobbies.list())
  }
  if(!mainGames()) {
    const route="#/games/commands?"+new URLSearchParams({command:formatSlash(id,args)})
    return navigate(item.label,gameRoute(route))
  }
  const store=arcade()
  const snapshot=()=>{const table=store.snapshot().table;if(!table) return null;const {agentConfig:_,...view}=table;return view}
  if(id==="game.table") return state("Current table",snapshot()??{status:"No table open"})
  if(id==="game.lobbies") {await store.refreshLobbies();const lobbies=store.snapshot().lobbies;if(lobbies.error) throw new Error(lobbies.error);return state("Open lobbies",lobbies.items)}
  if(id==="game.invite") {
    if(origin==="agent") return review(item.label,"#/games")
    const game=args.game
    if(game!=="lines" && game!=="takeaway" && game!=="volley") throw new Error("Choose a game.")
    await store.openGuest(game,0)
    const table=snapshot()
    if(!table?.guest || table.phase==="failed") throw new Error(store.snapshot().notice??"The table did not open.")
    return state("Send this link to a friend",{link:table.guest.link,game:table.gameName,status:table.status})
  }
  if(id==="game.practice" || id==="game.restart") {
    if(origin==="agent") return review(item.label,"#/games")
    if(snapshot()?.mode==="live") throw new Error("Leave the live table first.")
    const game=id==="game.practice"?args.game:snapshot()?.game
    if(game!=="lines" && game!=="takeaway" && game!=="volley") throw new Error("Open a local practice table first.")
    const computer=id==="game.practice"?args.opponent==="computer":snapshot()?.computer!==null
    await store.startPractice(game,[],computer?1:null)
    const table=snapshot()
    if(!table || table.error) throw new Error(table?.error??"Practice did not start.")
    return state("Practice "+table.gameName,table)
  }
  if(id==="game.move") {
    const table=snapshot(), move=Number(args.move)
    if(!table || !/^\d{1,2}$/.test(args.move??"") || !table.options.includes(move)) throw new Error("Choose a legal move at the current table.")
    if(origin==="agent") return review("Review this move at the table","#/games/play",{move})
    if(table.mode==="live" && table.matchId) {
      const ticket=crypto.randomUUID()
      stagedMove={ticket,match:table.matchId,turn:table.moves.length,move,seat:table.seat}
      return {kind:"review",title:"Review live move",data:{game:table.gameName,table:table.matchId,turn:table.moves.length+1,seat:table.seat,move},
        confirmation:{ticket,label:"Sign move "+move}}
    }
    await store.playMove(move)
    const next=snapshot()
    if(!next || next.error || next.moves.length===table.moves.length) throw new Error(next?.error??"The game refused this move.")
    return state("Move applied",next)
  }
  if(origin==="agent") return review(item.label,"#/games/play")
  if(id==="game.leave") store.dispatch({...SYNC,kind:"leave-table"})
  if(id==="game.open") store.dispatch({...SYNC,kind:args.proof==="zk"?"request-create-zk":"request-create",game:args.game==="lines"?"lines":"takeaway"})
  if(["game.join","game.resume","game.refund"].includes(id) && !cashId.test(args.lobby??"")) throw new Error("Enter a Base table ID.")
  if(id==="game.join") {
    if(!store.snapshot().lobbies.items.some(l=>l.lobbyId===args.lobby)) throw new Error("This lobby is unavailable. Refresh open lobbies.")
    store.dispatch({...SYNC,kind:"request-join",lobbyId:args.lobby!})
  }
  if(id==="game.resume") {
    if(!store.snapshot().walletTables.seats.some(s=>s.matchId===args.lobby)) throw new Error("Recover the seat first.")
    store.dispatch({...SYNC,kind:"resume-seat",lobbyId:args.lobby!})
    if(snapshot()?.matchId!==args.lobby) throw new Error(store.snapshot().notice??"The table did not open.")
  }
  if(id==="game.seats") store.dispatch({...SYNC,kind:"recover-seats"})
  if(id==="game.refund" || id==="game.withdraw") {
    store.dispatch({...SYNC,kind:"navigate",route:"play"})
    return review("Review in My tables","#/games/play")
  }
  return navigate(item.label,id==="game.open"||id==="game.join"?"#/games":"#/games/play")
}

export async function runArcadeCommand(id:string,args:CommandArgs={},options:{origin?:"person"|"agent"}={}):Promise<CommandResult> {
  const input=validateCommand(id,args)
  return execute(input.item,input.args,options.origin??"agent")
}
