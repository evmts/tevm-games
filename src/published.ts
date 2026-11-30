import { Effect, ManagedRuntime } from "effect"
import { parseConfig } from "../network/config.vibe"
import { publicGames } from "../network/catalog.vibe"
import { chainLayer } from "../network/lobby.vibe"
import { browserChainPlatform } from "./engine.ts"

async function open() {
  const response = await fetch("/api/network")
  if (!response.ok) throw new Error("Base is offline.")
  const config = await Effect.runPromise(parseConfig(await response.json()))
  const runtime = ManagedRuntime.make(chainLayer(config, browserChainPlatform))
  const catalog = publicGames(config)
  return {
    list: () => runtime.runPromise(catalog.list()),
    artifact: (id: `0x${string}`) => runtime.runPromise(catalog.artifact(id))
  }
}

let loading: ReturnType<typeof open> | undefined
export function publishedGames() {
  return loading ??= open().catch(error => { loading = undefined; throw error })
}
