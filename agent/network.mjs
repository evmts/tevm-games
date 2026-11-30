import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"
import { Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { parseConfig } from "../network/config.vibe"
import { publicGames } from "../network/catalog.vibe"
import { participant } from "../network/agent.vibe"
import { chainLayer } from "../network/lobby.vibe"
import { serveRelay } from "../network/relay.vibe"
import { fetchRelay, nodeSqlite } from "../network/platform.ts"
import { sqlEventStore } from "../network/store.vibe"

// `games` is the layer that runs game modules. The host passes the one it uses for practice tables.
export async function localNetwork(directory, games) {
  if (!process.env.ARCADE_PUBLIC_NETWORK) return null
  const settings = JSON.parse(process.env.ARCADE_PUBLIC_NETWORK)
  const config = await Effect.runPromise(parseConfig(settings))
  const platform = Layer.merge(FetchHttpClient.layer, games)
  let database
  let handler
  const relay = process.env.ARCADE_RELAY_URL ? fetchRelay(process.env.ARCADE_RELAY_URL) : async request => {
    handler ??= (async () => {
      // Module-game streams get their own file. The earlier channels.sqlite holds bytecode games and stays unread.
      database = new DatabaseSync(join(directory,"wasm-channels.sqlite"))
      database.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;")
      const store = await Effect.runPromise(sqlEventStore(nodeSqlite(database)))
      return serveRelay({config,store,platform})
    })().catch(error => {database?.close(); database = undefined; handler = undefined; throw error})
    return (await handler)(request)
  }
  const runtime = ManagedRuntime.make(chainLayer(config,platform))
  const actions = participant(config,relay)
  const catalog = publicGames(config)
  return {settings, relay, published: () => runtime.runPromise(catalog.list()),
    publication: id => runtime.runPromise(catalog.artifact(id)), tables:(game)=>runtime.runPromise(actions.tables(game)),
    create:(...args)=>runtime.runPromise(actions.create(...args)),join:(...args)=>runtime.runPromise(actions.join(...args)), observe:(...args)=>runtime.runPromise(actions.observe(...args)),
    prepare:(...args)=>runtime.runPromise(actions.prepare(...args)),
    submit:(...args)=>runtime.runPromise(actions.submit(...args)),
    witness:(...args)=>runtime.runPromise(actions.witness(...args)),
    settlement:(...args)=>runtime.runPromise(actions.settlement(...args)),
    async close(){await runtime.dispose();database?.close()} }
}
