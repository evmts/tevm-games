import { readFile } from "node:fs/promises"
import { runtimeLayer } from "../channel/Rules.vibe"

// The Node host loads the same runtime/wasmi.wasm as the browser and the Worker.
// Build it with `node runtime/build.mjs`.
const bytes = await readFile(new URL("../runtime/wasmi.wasm", import.meta.url))

/** Provides `GameRuntime` and nothing else. */
export const nodeGameLayer = runtimeLayer(bytes)
