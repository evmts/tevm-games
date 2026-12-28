import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { Effect, Layer, ManagedRuntime } from "effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Eip712Live } from "voltaire-effect/crypto"
import { makeGuestTables, rulesByHash, sqlGuestSeats } from "../network/guest.vibe"
import { makeBell, nodeSqlite } from "../network/platform.ts"
import { sqlEventStore } from "../network/store.vibe"
import { nodeGameLayer } from "./runtime.mjs"

/**
 * Free tables on this machine: the same host the Worker runs, over one SQLite file.
 * `directory` null keeps the tables in memory. Tests use `wrap` to make the event store fail.
 */
export async function openGuestTables(directory, wrap = events => events) {
  const games = Object.values(JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url), "utf8")))
  const database = new DatabaseSync(directory === null ? ":memory:" : join(directory, "guest-tables.sqlite"))
  const runtime = ManagedRuntime.make(Layer.mergeAll(VoltaireAbiCodecLive, Eip712Live, nodeGameLayer))
  const known = await runtime.runPromise(rulesByHash(games))
  const sql = nodeSqlite(database)
  const tables = makeGuestTables({
    seats: sqlGuestSeats(sql),
    events: wrap(await Effect.runPromise(sqlEventStore(sql))),
    bell: makeBell(),
    rules: hash => known.get(hash) ?? null
  })
  return {
    handle: request => runtime.runPromise(tables.handle(request)),
    async close() { await runtime.dispose(); database.close() }
  }
}
