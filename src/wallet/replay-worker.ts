import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { publicBaseTransport } from "./base-rpc.vibe"
import { hashHex } from "@tevm/voltaire/Keccak256"
import { ReplayKeccakLayer, ReplayMeterNoop, WasmSource, wasmCallEngine } from "@tevm/effect/replay"
import engineUrl from "@tevm/effect/zevm-call.wasm?url&inline"
import { previewAtHead, replayConfirmed } from "./fork.vibe"
import type { ReplayRequest } from "./replay.ts"

// The compiler embeds the pinned WASM in this worker. A fresh worker owns each replay.
// The page starts it from a blob URL, where a split chunk cannot be found. The library would load
// its hash on demand and become one, so the hash is given to it here.
const keccak = ReplayKeccakLayer({ hashHex: hex => Effect.sync(() => "0x" + Array.from(hashHex(hex), byte => byte.toString(16).padStart(2, "0")).join("")) })
const platform = Layer.merge(FetchHttpClient.layer,Layer.succeed(HttpClient.TracerPropagationEnabled,false))
const runtime = Layer.mergeAll(wasmCallEngine(WasmSource.Url({url:engineUrl})),ReplayMeterNoop,keccak,Layer.provideMerge(publicBaseTransport(import.meta.env.VITE_BASE_RPC || "https://mainnet.base.org"),platform))
self.onmessage = async (event:MessageEvent<ReplayRequest>) => {
  const req=event.data
  const work=req.kind==="transaction" ? replayConfirmed(req.hash) : previewAtHead(req.from,req.tx)
  try { self.postMessage({ok:true,value:await Effect.runPromise(Effect.provide(work,runtime))}) }
  catch (e) {
    const reason=e && typeof e==="object" && "message" in e && typeof e.message==="string" ? e.message.replace(/https?:\/\/\S+/g,"Base RPC").slice(0,230) : ""
    self.postMessage({ok:false,message:reason || "Local replay could not load the required Base state."})
  }
}
