// Node loader shared by the tests, the benchmark and the command line.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadRuntime } from "../../../runtime/host.mjs"

const here = fileURLToPath(new URL("..", import.meta.url))
export const out = process.env.PORT_OUT || join(here, "out")
export const run = await loadRuntime(readFileSync(new URL("../../../runtime/wasmi.wasm", import.meta.url)))
export const kernels = Object.fromEntries(["linked", "host"].map(k => [k, new WebAssembly.Module(readFileSync(join(out, "kernel-" + k + ".wasm")))]))
const repo = JSON.parse(readFileSync(new URL("../../../generated/games.json", import.meta.url), "utf8"))
export const games = {
  ...Object.fromEntries(Object.entries(repo).map(([name, { runtime }]) => [name, new Uint8Array(Buffer.from(runtime.slice(2), "hex"))])),
  ...Object.fromEntries(["thaw-5x2", "thaw-4x3", "thaw-5x5"].map(name => [name, new Uint8Array(readFileSync(join(out, name + ".wasm")))]))
}
