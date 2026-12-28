import companion from "../agent/companion.mjs?raw"
import replay from "../agent/replay.mjs?raw"
import { INVITE_PATH, invitePage } from "../src/invite.ts"
import type { GameKind } from "../src/port.ts"
import { conversationPath, publicOrigin, routeConversation } from "./conversation-http.ts"
export { ArcadeConversations } from "./conversation-store.ts"
export { GuestTable } from "./guest-table.ts"
import { refuseOpening } from "./openings.ts"
import { nativeReleaseResponse } from "./native-release.ts"
import { DurableObject } from "cloudflare:workers"
import { FetchHttpClient } from "effect/http"
import { Effect, Layer } from "effect"
import { workerGameLayer } from "./rules.ts"
import { serveRelay } from "../network/relay.vibe"
import { sqlEventStore } from "../network/store.vibe"
import { durableObjectSql, toFetchHandler } from "../network/platform.ts"

interface Environment {
  ASSETS: Fetcher
  CONVERSATIONS: DurableObjectNamespace
  MATCHES: DurableObjectNamespace
  NETWORK: string
  OPENINGS: RateLimit
  TABLES: DurableObjectNamespace
}

export class GameHub extends DurableObject<Environment> {
  private handler?: Promise<(request: Request) => Promise<Response>>
  async fetch(request: Request) {
    this.handler ??= (async () => {
      const store = await Effect.runPromise(sqlEventStore(durableObjectSql(this.ctx.storage.sql)))
      // The hub checks every move in the same pinned interpreter as the browser and the local agent.
      const platform = Layer.merge(FetchHttpClient.layer, workerGameLayer)
      return toFetchHandler(await serveRelay({ config: JSON.parse(this.env.NETWORK), store, platform }))
    })().catch(error => { this.handler = undefined; throw error })
    return (await this.handler)(request)
  }
}

export default {
  async fetch(request: Request, env: Environment) {
    const path = new URL(request.url).pathname
    if(path==="/downloads/base-arcade-agent.mjs" && ["GET","HEAD"].includes(request.method)) return new Response(request.method==="HEAD"?null:companion,{headers:{"content-type":"text/javascript; charset=utf-8","content-disposition":"attachment; filename=base-arcade-agent.mjs","cache-control":"no-cache","x-content-type-options":"nosniff"}})
    // One file with no dependencies, so a stranger can read it before running it.
    if (path === "/downloads/replay.mjs" && ["GET", "HEAD"].includes(request.method)) return new Response(request.method === "HEAD" ? null : replay, {
      headers: { "content-type": "text/javascript; charset=utf-8", "content-disposition": "attachment; filename=replay.mjs", "cache-control": "no-cache", "x-content-type-options": "nosniff" }
    })
    const invited = INVITE_PATH.exec(path)
    if (invited && ["GET", "HEAD"].includes(request.method)) {
      const page = await env.ASSETS.fetch(new Request(new URL("/", request.url)))
      if (!page.ok) return page
      const html = invitePage(await page.text(), invited[1] as GameKind, publicOrigin(new URL(request.url).origin))
      return new Response(request.method === "HEAD" ? null : html, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" }
      })
    }
    if (conversationPath(path)) return routeConversation(request, env.CONVERSATIONS)
    const release = nativeReleaseResponse(path,request.method)
    if (release) return release
    if (path === "/api/network") return env.NETWORK ? new Response(env.NETWORK, {
      headers: { "content-type": "application/json", "cache-control": "no-store" }
    }) : new Response("Base lobbies are offline.", { status: 503 })
    const match = /^\/api\/matches\/(8453:0x[0-9a-f]{40}:[1-9][0-9]{0,17})(?:\/events)?$/.exec(path)
    if (match && env.NETWORK) return env.MATCHES.get(env.MATCHES.idFromName(match[1])).fetch(request)
    const table = /^\/api\/tables\/(0x[0-9a-f]{32})(?:\/(?:join|events|rematch))?$/.exec(path)
    if (table) {
      const refused = request.method === "PUT" ? await refuseOpening(request, env.OPENINGS) : null
      if (refused) return refused
      return env.TABLES.get(env.TABLES.idFromName(table[1])).fetch(request)
    }
    if (path.startsWith("/api/")) return new Response("Unavailable", {status:404})
    return env.ASSETS.fetch(request)
  }
}
