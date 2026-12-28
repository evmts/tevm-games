import { play } from "./player.vibe"
import { chooseMove } from "./opponent.vibe"
import { Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Eip712Live } from "voltaire-effect/crypto"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import runtimeUrl from "../runtime/wasmi.wasm?url"
import { interpreter } from "virtual:arcade-pins"
import { resultOf, runtimeLayer, stateAfter, type Rules } from "../channel/Rules.vibe"
import games from "../generated/games.json"
import type { EnginePort, GameKind, ResultCode } from "./port.ts"

export const gameRules = games as unknown as Record<GameKind, Rules>
/**
 * Provides `GameRuntime`: the pinned interpreter that runs every game module. Its bytes are
 * compiled only when they match the pin compiled into this bundle.
 */
export const callEngine = runtimeLayer({ url: runtimeUrl, integrity: interpreter })
// Standard JSON-RPC CORS preflights accept Content-Type and can reject traceparent.
// Effect still records the browser span locally.
export const browserChainPlatform = Layer.mergeAll(callEngine, FetchHttpClient.layer,
  Layer.succeed(HttpClient.TracerPropagationEnabled,false))
const runtime = ManagedRuntime.make(Layer.mergeAll(VoltaireAbiCodecLive, callEngine,Eip712Live))

export const engine: EnginePort = {
  initial: game => runtime.runPromise(stateAfter(gameRules[game])),
  step: (game, state, seat, data) => runtime.runPromise(play(gameRules[game], state, seat, data)),
  result: async (game, state) => await runtime.runPromise(resultOf(gameRules[game], state)) as ResultCode,
  choose: async (game, state) => {
    const { seat, data } = await runtime.runPromise(chooseMove(gameRules[game], state).pipe(Effect.timeout("10 seconds")))
    return { seat, moveData: data }
  }
}

export const ruleRuntime = runtime
