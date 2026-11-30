export interface Listing { id: string; name: string; description: string }
/** `runtime` is the game's WebAssembly module as lower-case hex. */
export interface Artifact extends Listing { runtime: `0x${string}` }
const idPattern = /^0x[0-9a-f]{64}$/
const MAX_MODULE = 65536
const WASM_MAGIC = "0x0061736d01000000"
// Cache keys are specific to module games, so records of the earlier bytecode games are never offered.
const CATALOG_KEY = "arcade.wasm.catalog"
const GAME_KEY = "arcade.wasm.game."

async function cached<T>(key: string, url: string, valid: (value: unknown) => value is T): Promise<T | null> {
  try {
    const response = await fetch(url, { headers: { Accept: "application/json" } })
    if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
      const value = await response.json()
      if (!valid(value)) throw new Error("Invalid game catalogue.")
      try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* A full cache can still serve online reads. */ }
      return value
    }
  } catch { /* Offline reads use the last validated record. */ }
  try { const value = JSON.parse(localStorage.getItem(key) || "null"); return valid(value) ? value : null } catch { return null }
}
function listing(value: unknown): value is Listing {
  if (!value || typeof value !== "object") return false
  const row = value as Partial<Listing>
  return typeof row.id === "string" && idPattern.test(row.id) && typeof row.name === "string" && typeof row.description === "string"
}
export async function listAuthored() {
  const local = await cached(CATALOG_KEY, "/api/catalog", (value): value is Listing[] =>
    Array.isArray(value) && value.every(listing)) ?? []
  const listings = new Map(local.map(game => [game.id, game]))
  try {
    const {publishedGames} = await import("./published.ts")
    const published = await (await publishedGames()).list()
    for (const game of published) {
      if (!listings.has(game.id)) listings.set(game.id, game)
    }
    // Cache public listings separately: /api/catalog contains this device's authored games.
    localStorage.setItem(CATALOG_KEY + ".base", JSON.stringify(published))
  } catch {
    try {
      const prior: unknown = JSON.parse(localStorage.getItem(CATALOG_KEY + ".base") || "[]")
      if (Array.isArray(prior)) for (const game of prior) if (listing(game) && !listings.has(game.id)) listings.set(game.id, game)
    } catch { /* A missing offline catalogue still allows local games. */ }
  }
  return [...listings.values()]
}
export async function readAuthored(id: string) {
  if (!idPattern.test(id)) throw new Error("Invalid game ID.")
  const row = await cached(GAME_KEY + id, "/api/catalog/" + id, (value): value is Artifact => {
    if (!listing(value) || value.id !== id) return false
    const runtime = (value as Partial<Artifact>).runtime
    return typeof runtime === "string" && runtime.startsWith(WASM_MAGIC) && runtime.length <= 2 + 2 * MAX_MODULE &&
      /^0x(?:[0-9a-f]{2})+$/.test(runtime)
  })
  if (row) return row
  const {publishedGames} = await import("./published.ts")
  const game = await (await publishedGames()).artifact(id as `0x${string}`)
  try { localStorage.setItem(GAME_KEY + id, JSON.stringify(game)) } catch { /* Keep the verified in-memory copy. */ }
  return game
}
export async function mcpConfiguration(game?: string): Promise<string | null> {
  const response = await fetch("/api/agent", {headers:{Accept:"application/json"}})
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return null
  const config = await response.json()
  const server = config.mcpServers?.arcade
  if (typeof server?.command !== "string" || !Array.isArray(server.args)) return null
  if (game) server.args.push("--game=" + game)
  return JSON.stringify(config, null, 2)
}
