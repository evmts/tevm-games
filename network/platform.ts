// Host adapters. Plain TypeScript because they touch fetch, Request and SQL drivers.
import type { Bell } from "./guest.vibe"
import type { SqlExec } from "./store.vibe"
import { MAX_MOVE_BYTES, type RelayRequest, type RelayResponse } from "./wire.vibe"

type Relay = (request: RelayRequest) => Promise<RelayResponse>

/** Client side: reach a hub over HTTP. Pass the result as `NetworkOptions.relay`. */
export const fetchRelay = (baseUrl: string, timeout = 20_000): Relay => async (request) => {
  const response = await fetch(baseUrl.replace(/\/+$/, "") + request.path, {
    method: request.method,
    // A connection that hangs must fail, or the page would wait for it instead of sending again.
    signal: AbortSignal.timeout(timeout),
    ...(request.body === null ? {} : { headers: { "content-type": "application/json" }, body: request.body })
  })
  return { status: response.status, body: await response.text() }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
  "access-control-allow-headers": "content-type"
}

/** Hub side: expose `serveRelay(...)` as a Fetch handler (Workers, Durable Objects, Bun, Deno). */
export const toFetchHandler = (relay: Relay) => async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  let body: string | null = null
  if ((request.method === "POST" || request.method === "PUT") && request.body) {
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
  const url = new URL(request.url)
  const reply = await relay({
    method: request.method,
    path: url.pathname + url.search,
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

/** How many reads may wait on one table. Later readers get an immediate answer. */
const MAX_WAITERS = 32

/** Wakes the reads that wait on a table. It holds no game data, so losing it loses nothing. */
export function makeBell(): Bell {
  const waiting = new Map<string, Set<() => void>>()
  return {
    ring(id: string) {
      const readers = waiting.get(id)
      waiting.delete(id)
      if (readers !== undefined) for (const wake of readers) wake()
    },
    /** Listens at once. `changed` resolves on the next ring of `id`, after `ms`, or on `stop`. */
    listen(id: string, ms: number) {
      const readers = waiting.get(id) ?? new Set<() => void>()
      if (readers.size >= MAX_WAITERS) return { changed: Promise.resolve(), stop: () => {} }
      waiting.set(id, readers)
      let stop = () => {}
      const changed = new Promise<void>((resolve) => {
        stop = () => {
          clearTimeout(timer)
          readers.delete(stop)
          if (readers.size === 0 && waiting.get(id) === readers) waiting.delete(id)
          resolve()
        }
        const timer = setTimeout(stop, ms)
        readers.add(stop)
      })
      return { changed, stop }
    }
  }
}
