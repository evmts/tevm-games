import { networkPorts } from "./network.ts"
import { guestTables } from "./guest.ts"
import { browserPlatform } from "./platform.ts"
import { listAuthored, mcpConfiguration } from "./localCatalog.ts"
import { moduleId } from "./player.vibe"
import { engine, gameRules, ruleRuntime } from "./engine.ts"
import type { ArcadePort, GameKind } from "./port.ts"

// `engine` runs each game's WebAssembly module in the bundled interpreter. Nothing here reaches a chain or a server
// to decide a move; the network ports replay the same modules through the same interpreter.
export async function connect(): Promise<ArcadePort> {
  const kinds = Object.keys(gameRules) as GameKind[]
  const hashes = await Promise.all(kinds.map(kind => ruleRuntime.runPromise(moduleId(gameRules[kind].runtime))))
  const base = (import.meta.env.VITE_RELAY_URL || "/api").replace(/\/+$/, "")
  return {
    engine,
    ...networkPorts(),
    guests: guestTables({
      run: effect => ruleRuntime.runPromise(effect as never),
      games: Object.fromEntries(kinds.map((kind, at) => [kind, { rules: gameRules[kind], hash: hashes[at]! }])) as unknown as
        Parameters<typeof guestTables>[0]["games"],
      storage: { get: key => browserPlatform.readStorage(key), set: (key, value) => browserPlatform.writeStorage(key, value) },
      random: bytes => crypto.getRandomValues(new Uint8Array(bytes)),
      async request(method, path, body, signal) {
        const response = await fetch(base + path, {
          method, signal, cache: "no-store",
          ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
        })
        return { status: response.status, body: await response.text() }
      },
      onWake(listener) {
        const visible = () => { if (document.visibilityState === "visible") listener() }
        window.addEventListener("online", listener)
        document.addEventListener("visibilitychange", visible)
        return () => {
          window.removeEventListener("online", listener)
          document.removeEventListener("visibilitychange", visible)
        }
      }
    }),
    agent: { games: listAuthored, endpoint: async game => {
      const url = import.meta.env.VITE_MCP_URL
      if (!game && typeof url === "string" && url !== "") return { url }
      const id = game && await ruleRuntime.runPromise(moduleId(gameRules[game].runtime))
      const config = await mcpConfiguration(id).catch(() => null)
      return config ? { url: config } : null
    } }
  }
}
