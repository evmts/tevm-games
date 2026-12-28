import { DurableObject } from "cloudflare:workers"
import { Effect, Layer, ManagedRuntime } from "effect"
import { Eip712Live } from "voltaire-effect/crypto"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import games from "../generated/games.json"
import type { Rules } from "../channel/Rules.vibe"
import { makeGuestTables, rulesByHash, sqlGuestSeats } from "../network/guest.vibe"
import { durableObjectSql, makeBell, toFetchHandler } from "../network/platform.ts"
import { sqlEventStore } from "../network/store.vibe"
import { workerGameLayer } from "./rules.ts"

/** A table closes this long after its last change. */
const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

/** One free table: its two seats and its signed moves. Nothing here reads a chain. */
export class GuestTable extends DurableObject {
  private handler?: Promise<(request: Request) => Promise<Response>>

  async fetch(request: Request) {
    // A guessed or expired link must not create storage. Only opening a table does.
    if (request.method !== "PUT" && request.method !== "OPTIONS" && await this.ctx.storage.getAlarm() === null) {
      return Response.json(
        { code: "unknown-table", message: "This table is closed or the link is incomplete. Free tables close seven days after the last move." },
        { status: 404, headers: { "access-control-allow-origin": "*" } }
      )
    }
    this.handler ??= this.start().catch(error => { this.handler = undefined; throw error })
    const response = await (await this.handler)(request)
    if (response.ok && (request.method === "PUT" || request.method === "POST")) {
      await this.ctx.storage.setAlarm(Date.now() + LIFETIME_MS)
    }
    return response
  }

  async alarm() {
    this.handler = undefined
    await this.ctx.storage.deleteAll()
  }

  private async start() {
    const runtime = ManagedRuntime.make(Layer.mergeAll(VoltaireAbiCodecLive, Eip712Live, workerGameLayer))
    const sql = durableObjectSql(this.ctx.storage.sql)
    const known = await runtime.runPromise(rulesByHash(Object.values(games) as unknown as Rules[]))
    const tables = makeGuestTables({
      seats: sqlGuestSeats(sql),
      events: await Effect.runPromise(sqlEventStore(sql)),
      bell: makeBell(),
      rules: hash => known.get(hash) ?? null
    })
    return toFetchHandler(request => runtime.runPromise(tables.handle(request)))
  }
}
