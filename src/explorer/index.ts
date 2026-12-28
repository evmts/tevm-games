import { href } from "./model.vibe"
import { Effect, Exit, Layer, ManagedRuntime, Scope } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { publicBaseTransport } from "../wallet/base-rpc.vibe"
import { BrowserHost } from "@effect/ui/html"
import { ExplorerView, Msg, waiting, type Screen } from "./View.vibe"
import { readExplorer } from "./reader.vibe"
import { locationQuery } from "./route.ts"
import "./explorer.css"

export interface ExplorerOptions {
  replay?: (hash: string, signal?: AbortSignal) => Promise<{status:string; gasUsed:string; calls:number}>
}

/** Mount a read-only Base explorer. Its links work without a wallet or an arcade lobby. */
export function mountExplorer(host: HTMLElement, initialQuery?: string, options:ExplorerOptions = {}): () => void {
  const endpoint = import.meta.env.VITE_BASE_RPC || import.meta.env.VITE_BASE_RPC_URL || "https://mainnet.base.org"
  const source = endpoint === "https://mainnet.base.org" ? "Base JSON-RPC · Base / PublicNode" : "Base JSON-RPC · " + new URL(endpoint, location.href).host
  // Base permits Content-Type in its CORS preflight. Keep Effect tracing on the browser side.
  const browser = Layer.merge(FetchHttpClient.layer,Layer.succeed(HttpClient.TracerPropagationEnabled,false))
  const runtime = ManagedRuntime.make(publicBaseTransport(endpoint).pipe(Layer.provideMerge(browser)))
  const scope = Scope.makeUnsafe()
  const slot = document.createElement("div")
  host.append(slot)
  const root = Effect.runPromise(Scope.provide(scope)(BrowserHost.mountEffect(ExplorerView, {}, slot,{head:false})))
  let current = ""
  let request: AbortController | undefined
  let closed = false
  let last:Screen = waiting(source)
  let replaying:AbortController | undefined
  const show = async (screen:Screen, active:AbortController) => {
    const ui = await root
    if (closed || active.signal.aborted) return
    last = screen
    ui.send(Msg.Changed({screen}))
  }
  async function replay() {
    const active = request
    if (!active || replaying === active || !options.replay || last.phase !== "ready" || !["ready","failed"].includes(last.replay)) return
    const screen = last
    replaying = active
    await show({...screen,replay:"running",replayResult:"Replaying this transaction locally… This can take a minute."},active)
    if (active.signal.aborted || closed) return
    try {
      const result = await options.replay(screen.data.subtitle,active.signal)
      const gas = /^\d+$/.test(result.gasUsed) ? BigInt(result.gasUsed).toLocaleString("en-US") : result.gasUsed
      const status = result.status === "success" ? "Replay succeeded" : result.status === "reverted" ? "Replay reverted" : result.status
      await show({...screen,replay:"done",replayResult:status+" · "+gas+" gas · "+result.calls+(result.calls===1 ? " call" : " calls")},active)
    } catch (cause) {
      const reason = cause instanceof Error && cause.message ? cause.message : "The historical state or transaction type may be unavailable."
      await show({...screen,replay:"failed",replayResult:"Local replay could not complete. "+reason},active)
    } finally {
      if (replaying === active) replaying = undefined
    }
  }

  async function read(input:string) {
    request?.abort()
    const active = new AbortController()
    request = active
    current = input
    await show(waiting(source),active)
    if (closed || active.signal.aborted) return
    if (!navigator.onLine) {
      await show({...waiting(source),phase:"error",message:"You’re offline. Connect to read Base."},active)
      return
    }
    try {
      const data = await runtime.runPromise(readExplorer(input).pipe(Effect.timeout("35 seconds")),{signal:active.signal})
      const mined = data.fields.some(f=>f.name==="Block")
      await show({...waiting(source),phase:"ready",message:"",data,
        replay:options.replay && data.title==="Transaction" && mined ? "ready" : "hidden"},active)
    } catch (cause) {
      const reason = cause as { _tag?:string; message?:string; statusCode?:number; code?:number }
      const message = reason._tag === "ExplorerError" && reason.message ? reason.message :
        !navigator.onLine ? "You’re offline. Connect to read Base." :
        reason.statusCode === 429 || reason.code === -32005 ? "Base RPC is rate-limiting requests. Try again shortly." :
        "Base RPC is unavailable. Try again."
      await show({...waiting(source),phase:"error",message},active)
    }
  }
  const onRoute = () => {
    const input = locationQuery(location.hash)
    if (input !== undefined) void read(input)
  }
  // A loaded report stays through connection changes. Only unfinished or failed reads restart.
  const onConnection = () => { if (last.phase !== "ready") void read(current) }
  const onClick = (event:MouseEvent) => {
    if (!(event.target instanceof Element)) return
    if (event.target.closest("[data-be-retry]")) void read(current)
    if (event.target.closest("[data-be-replay]")) void replay()
  }
  const onSearch = (event:SubmitEvent) => {
    if (!(event.target instanceof HTMLFormElement)) return
    event.preventDefault()
    const value = String(new FormData(event.target).get("query") ?? "").trim()
    const route = href(value)
    if (route === location.hash) onRoute()
    else location.hash = route
  }
  host.addEventListener("submit",onSearch)
  host.addEventListener("click",onClick)
  window.addEventListener("hashchange",onRoute)
  window.addEventListener("online",onConnection)
  window.addEventListener("offline",onConnection)
  void read(initialQuery ?? locationQuery(location.hash) ?? "")
  return () => {
    closed = true
    request?.abort()
    host.removeEventListener("submit",onSearch)
    host.removeEventListener("click",onClick)
    window.removeEventListener("hashchange",onRoute)
    window.removeEventListener("online",onConnection)
    window.removeEventListener("offline",onConnection)
    void Effect.runPromise(Scope.close(scope,Exit.void))
    void runtime.dispose()
    slot.remove()
  }
}
