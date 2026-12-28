import { subscribeLive } from "./subscribeLive.ts"
import { Effect, ManagedRuntime } from "effect"
import { gameWallet } from "./wallet/browser.ts"
import { connectNetwork, makeClient, type NetworkClient } from "../network/client.vibe"
import { parseConfig, type NetworkConfig } from "../network/config.vibe"
import { chainLayer, ZERO_ADDRESS } from "../network/lobby.vibe"
import { fetchRelay } from "../network/platform.ts"
import { storedOutbox } from "../network/outbox.ts"
import { replayArchive, type ArchivedMatch } from "../channel/Journal.vibe"
import { gameRules, ruleRuntime, browserChainPlatform } from "./engine.ts"
import type { ArcadePort } from "./port.ts"

export function networkPorts(): Pick<ArcadePort, "lobbies" | "matches"> {
  const platform = browserChainPlatform
  const relay = fetchRelay(import.meta.env.VITE_RELAY_URL || "/api")
  const outbox = storedOutbox({
    get: key => localStorage.getItem(key),
    set: (key, value) => value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value)
  })
  let settings: Promise<NetworkConfig> | undefined
  function config() {
    return settings ??= (async () => {
      const response = await fetch("/api/network")
      if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
        throw new Error("Base lobbies are offline.")
      }
      return Effect.runPromise(parseConfig(await response.json()))
    })().catch(e => { settings = undefined; throw e })
  }
  const discovery = async () => {
    const cfg = await config()
    const runtime = ManagedRuntime.make(chainLayer(cfg, platform))
    const model = makeClient(cfg, ZERO_ADDRESS, relay)
    return () => runtime.runPromise(model.list())
  }
  let list: ReturnType<typeof discovery> | undefined
  let connected: Promise<NetworkClient> | undefined
  async function connectPlayer(interactive: boolean) {
    const cfg = await config()
    const wallet = await gameWallet(interactive)
    if (!wallet) throw new Error("Connect a Base wallet to play.")
    return connectNetwork({ config: cfg, wallet, platform, relay, interactive: false, outbox })
  }
  function player(interactive = true) {
    if (connected) return connected
    const attempt = connectPlayer(interactive)
    connected = attempt
    void attempt.catch(() => { if (connected === attempt) connected = undefined })
    return attempt
  }
  return {
    lobbies: {
      recover: async pending => {
        // Re-read the selected account on explicit recovery, including after a wallet switch.
        const fresh = await connectPlayer(true)
        try {
          const wallet = await fresh.lobbies.recover(pending)
          const previous = connected
          connected = Promise.resolve(fresh)
          void previous?.then(client => client.dispose()).catch(() => {})
          return wallet
        } catch (error) {
          await fresh.dispose()
          throw error
        }
      },
      refund: async id => (await player()).lobbies.refund(id),
      withdraw: async () => (await player()).lobbies.withdraw(),
      list: async () => {
        list ??= discovery().catch(e => { list = undefined; throw e })
        return (await list)()
      },
      quote: async action => (await player()).lobbies.quote(action),
      create: async (input, submitted) => (await player()).lobbies.create(input, submitted),
      join: async (input, submitted) => (await player()).lobbies.join(input, submitted)
    },
    matches: {
      watch(id, stream, error) {
        let cancelled = false
        let stop: (() => void) | undefined
        const key = "arcade.channel.v1." + id
        let known = 0
        const resume = async () => {
          try {
            const raw = localStorage.getItem(key)
            if (raw) {
              const { archive, game } = JSON.parse(raw) as {archive: ArchivedMatch; game: keyof typeof gameRules}
              const cached = await ruleRuntime.runPromise(replayArchive(id, archive, gameRules[game]))
              known = cached.events.length
              if (!cancelled) stream(cached)
            }
          } catch { /* A damaged or inaccessible cache does not block live updates. */ }
          if (cancelled) return
          stop = subscribeLive(async () => (await player(false)).matches, id, live => {
            if (live.opening) {
              try {
                const grant = localStorage.getItem("arcade.seat")
                const seat = grant && JSON.parse(grant)
                if (seat?.matchId === id && seat.game in gameRules) {
                  localStorage.setItem(key, JSON.stringify({game:seat.game, archive:{
                    matchId:id,opening:live.opening,events:live.events
                  }}))
                }
              } catch { /* Storage limits do not interrupt a live match. */ }
            }
            if (!cancelled) stream(live)
          }, error, known)
        }
        void resume().catch(e => { if (!cancelled) error(e) })
        return () => { cancelled = true; stop?.() }
      },
      submit: async input => (await player()).matches.submit(input)
    }
  }
}
