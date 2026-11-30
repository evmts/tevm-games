import { classify } from "../utilities/calls.ts"
// Platform boundary for injected providers. Only the selected provider sees wallet requests.
import { Effect } from "effect"
import { CustomTransport, type Eip1193Provider } from "voltaire-effect/transport"
import { BASE_CHAIN, walletIdentity, readBalance, readUsdcBalance, switchToBase, submitReviewed, type WalletTransaction } from "./operations.vibe"

interface Provider extends Eip1193Provider {
  on?(event:string, listener:()=>void):void
  removeListener?(event:string, listener:()=>void):void
}
interface Entry { id:string; name:string; provider:Provider; rdns:string }
export interface WalletSnapshot {
  address:string|null; chainId:string|null; balance:string|null; usdc:string|null; error:string|null
  pending:boolean; providers:{id:string;name:string}[]
}
const providers = new Map<string,Entry>()
const listeners = new Set<(state:WalletSnapshot)=>void>()
let state:WalletSnapshot = {address:null,chainId:null,balance:null,usdc:null,error:null,pending:false,providers:[]}
let selected:Entry|undefined
let listening = false
let version = 0
let observation = 0
let submitting = false
const saved = "arcade.wallet.provider.v1"
function remember(rdns:string|null) {
  try { if (rdns) sessionStorage.setItem(saved,rdns); else sessionStorage.removeItem(saved) } catch { /* private browsing */ }
}
function publish(patch:Partial<WalletSnapshot>) {
  state = {...state,...patch}
  for (const listen of listeners) listen(state)
}
function walletMessage(e:unknown) {
  if (typeof e === "object" && e !== null && "code" in e && e.code === 4001) return "You cancelled the wallet request."
  return e instanceof Error ? e.message.slice(0,220) : "Your wallet could not complete the request."
}
function add(entry:Entry) {
  if (providers.has(entry.id) || [...providers.values()].some(p=>p.provider===entry.provider)) return
  providers.set(entry.id,entry)
  publish({providers:[...providers.values()].map(({id,name})=>({id,name}))})
}
const changed = () => { void refreshWallet() }
const disconnected = () => { disconnectWallet() }
function select(entry:Entry|undefined) {
  for (const [event,listener] of [["accountsChanged",changed],["chainChanged",changed],["disconnect",disconnected]] as const) {
    selected?.provider.removeListener?.(event,listener)
    entry?.provider.on?.(event,listener)
  }
  selected=entry
  version++
}
export const walletSnapshot = () => state
export function subscribeWallet(listener:(s:WalletSnapshot)=>void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function discoverWallets() {
  if (!listening) {
    listening=true
    window.addEventListener("eip6963:announceProvider",event=>{
      const detail=(event as CustomEvent).detail
      const info=detail?.info
      if (typeof info?.uuid !== "string" || !/^[a-z0-9-]{1,72}$/i.test(info.uuid) || typeof info.name!=="string" ||
          typeof info.rdns!=="string" || typeof detail.provider?.request!=="function") return
      add({id:info.uuid,name:info.name.slice(0,64),rdns:info.rdns.slice(0,128),provider:detail.provider})
    })
  }
  window.dispatchEvent(new Event("eip6963:requestProvider"))
  const legacy=(window as Window & {ethereum?:Provider}).ethereum
  if (legacy && typeof legacy.request==="function") add({id:"injected",name:"Browser wallet",rdns:"injected",provider:legacy})
  return state.providers
}
export function getWalletProvider():Provider | undefined { return selected?.provider }
export async function refreshWallet() {
  const entry=selected
  if (!entry) return
  const ticket=++observation
  const current=()=>ticket===observation && selected===entry
  const transport=CustomTransport(entry.provider)
  try {
    const identity=await Effect.runPromise(Effect.provide(walletIdentity(false),transport))
    if (!current()) return
    publish({...identity,balance:null,usdc:null,error:identity.chainId!==BASE_CHAIN ? "Switch your wallet to Base to transact." : null})
    if (!identity.address || identity.chainId!==BASE_CHAIN) return
    const [eth,usdc]=await Promise.allSettled([
      Effect.runPromise(Effect.provide(readBalance(identity.address),transport)),
      Effect.runPromise(Effect.provide(readUsdcBalance(identity.address),transport))
    ])
    if (current()) publish({balance:eth.status==="fulfilled"?eth.value:null,
      usdc:usdc.status==="fulfilled"?usdc.value:null,
      error:eth.status==="rejected" ? "ETH balance unavailable. Refresh to try again." : null})
  } catch(e) { if (current()) publish({balance:null,usdc:null,error:walletMessage(e)}) }
}
export async function restoreWallet() {
  discoverWallets()
  if (selected) return
  let rdns:string|null=null
  try { rdns=sessionStorage.getItem(saved) } catch { return }
  const matches=[...providers.values()].filter(entry=>entry.rdns===rdns)
  if (matches.length===1) { select(matches[0]); await refreshWallet() }
}
export async function connectWallet(id?:string) {
  discoverWallets()
  if (state.pending) throw new Error("A wallet request is already open.")
  const entry=id ? providers.get(id) : selected ?? (providers.size===1 ? providers.values().next().value : undefined)
  if (!entry) { const error=providers.size ? "Choose the wallet you want to connect." : "Open this site in a wallet browser or install a browser wallet.";publish({error});throw new Error(error) }
  select(entry)
  const ticket=version
  const transport=CustomTransport(entry.provider)
  publish({pending:true,address:null,balance:null,usdc:null,chainId:null,error:null})
  try {
    const identity=await Effect.runPromise(Effect.provide(walletIdentity(true),transport))
    if (version!==ticket) return
    if (!identity.address) throw new Error("The wallet did not share an account.")
    if (identity.chainId!==BASE_CHAIN) await Effect.runPromise(Effect.provide(switchToBase(),transport))
    if (version!==ticket) return
    remember(entry.rdns)
    await refreshWallet()
  } catch(e) {
    if(version===ticket) { select(undefined);remember(null);publish({pending:false,address:null,chainId:null,balance:null,usdc:null,error:walletMessage(e)}) }
    throw e
  } finally { if (version===ticket) publish({pending:false}) }
}
export function disconnectWallet() {
  select(undefined);remember(null)
  publish({address:null,chainId:null,balance:null,usdc:null,pending:false,error:null})
}
export async function sendWalletTransaction(tx:WalletTransaction, expectedAccount:string) {
  const entry=selected
  if (!entry || state.address!==expectedAccount.toLowerCase() || state.chainId!==BASE_CHAIN) throw new Error("Reconnect the reviewed account on Base.")
  if (!classify({to:tx.to.toLowerCase(),data:tx.data ?? "0x",value:tx.value ?? "0x0"})) throw new Error("This wallet action is not supported.")
  if (submitting) throw new Error("A transaction is already awaiting confirmation.")
  const ticket=version
  submitting=true
  try {
    const { previewBaseTransaction }=await import("./replay.ts")
    await previewBaseTransaction(expectedAccount,tx)
    return await Effect.runPromise(Effect.provide(submitReviewed(tx,expectedAccount,()=>selected===entry && version===ticket),CustomTransport(entry.provider))) }
  finally { submitting=false }
}

/** Games use the same account choice as the wallet. Single legacy injectors also work on a direct game link. */
export async function gameWallet(interactive:boolean) {
  if (!selected) await restoreWallet()
  if (!selected && interactive) await connectWallet()
  if (!selected && !interactive && providers.size===1) return providers.values().next().value?.provider
  return selected?.provider
}
