import { networkPorts } from "./network.ts"
import { listAuthored, mcpConfiguration } from "./localCatalog.ts"
import { moduleId } from "./player.vibe"
import { engine, gameRules, ruleRuntime } from "./engine.ts"
import type { ArcadePort } from "./port.ts"

// `engine` runs each game's WebAssembly module in the bundled interpreter. Nothing here reaches a chain or a server
// to decide a move; the network ports replay the same modules through the same interpreter.
export async function connect(): Promise<ArcadePort> {
  return {
    engine,
    ...networkPorts(),
    agent: { games: listAuthored, endpoint: async game => {
      const url = import.meta.env.VITE_MCP_URL
      if (!game && typeof url === "string" && url !== "") return { url }
      const id = game && await ruleRuntime.runPromise(moduleId(gameRules[game].runtime))
      const config = await mcpConfiguration(id).catch(() => null)
      return config ? { url: config } : null
    } }
  }
}
