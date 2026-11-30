// The Worker build keeps "./wasmi.wasm" external and copies runtime/wasmi.wasm to
// worker-dist/wasmi.wasm, so Cloudflare compiles it once and hands us a WebAssembly.Module.
// @ts-ignore: resolved by the Worker bundler, not by TypeScript.
import runtimeModule from "./wasmi.wasm"
import { runtimeLayer } from "../channel/Rules.vibe"

/** Provides `GameRuntime` and nothing else. */
export const workerGameLayer = runtimeLayer(runtimeModule as WebAssembly.Module)
