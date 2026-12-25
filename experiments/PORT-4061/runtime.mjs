// The repository's interpreter host, found from TEVM_GAMES_ROOT or the enclosing checkout.
import { fileURLToPath, pathToFileURL } from "node:url"
const root = process.env.TEVM_GAMES_ROOT ?? fileURLToPath(new URL("../../", import.meta.url))
export const { loadRuntime } = await import(pathToFileURL(root.replace(/\/?$/, "/") + "runtime/host.mjs"))
export const { base, gameModule, op, makePrng } = await import(pathToFileURL(root.replace(/\/?$/, "/") + "test/support/wasm-game.mjs"))
