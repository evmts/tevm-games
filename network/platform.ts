// Host adapters. Plain TypeScript because they touch fetch, Request and SQL drivers.
import type { SqlExec } from "./store.vibe"
import { MAX_MOVE_BYTES, type RelayRequest, type RelayResponse } from "./wire.vibe"

type Relay = (request: RelayRequest) => Promise<RelayResponse>

/** Client side: reach a hub over HTTP. Pass the result as `NetworkOptions.relay`. */
export const fetchRelay = (baseUrl: string): Relay => async (request) => {
  const response = await fetch(baseUrl.replace(/\/+$/, "") + request.path, {
    method: request.method,
    ...(request.body === null ? {} : { headers: { "content-type": "application/json" }, body: request.body })
  })
  return { status: response.status, body: await response.text() }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type"
}

/** Hub side: expose `serveRelay(...)` as a Fetch handler (Workers, Durable Objects, Bun, Deno). */
export const toFetchHandler = (relay: Relay) => async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  let body: string | null = null
  if (request.method === "POST" && request.body) {
    const limit = MAX_MOVE_BYTES * 2 + 1024
    const reader = request.body.getReader()
    const bytes = new Uint8Array(limit)
    let used = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        if (used + part.value.length > limit) {
          await reader.cancel()
          return Response.json({code:"too-large",message:"Event exceeds the move size limit."},{status:413,headers:CORS})
        }
        bytes.set(part.value,used)
        used += part.value.length
      }
    } finally { reader.releaseLock() }
    body = new TextDecoder().decode(bytes.subarray(0,used))
  }
  const reply = await relay({
    method: request.method,
    path: new URL(request.url).pathname,
    body
  })
  return new Response(reply.body, { status: reply.status, headers: { ...CORS, "content-type": "application/json" } })
}

/** `ctx.storage.sql` of a SQLite-backed Durable Object. */
export const durableObjectSql = (sql: {
  exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> }
}): SqlExec => (query, params) => sql.exec(query, ...params).toArray()

/** `new DatabaseSync(path)` from node:sqlite. */
export const nodeSqlite = (database: {
  prepare(query: string): { all(...params: any[]): unknown[] }
}): SqlExec => (query, params) => database.prepare(query).all(...params) as Array<Record<string, unknown>>
