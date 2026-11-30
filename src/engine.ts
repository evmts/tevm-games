import { play } from "./player.vibe"
import { Layer, ManagedRuntime } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Eip712Live } from "voltaire-effect/crypto"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import runtimeUrl from "../runtime/wasmi.wasm?url"
import { resultOf, runtimeLayer, stateAfter, type Rules } from "../channel/Rules.vibe"
import games from "../generated/games.json"
import type { EnginePort, GameKind, ResultCode } from "./port.ts"

export const gameRules = games as unknown as Record<GameKind, Rules>
/** Provides `GameRuntime`: the pinned interpreter that runs every game module. */
export const callEngine = runtimeLayer(runtimeUrl)
// Standard JSON-RPC CORS preflights accept Content-Type and can reject traceparent.
// Effect still records the browser span locally.
export const browserChainPlatform = Layer.mergeAll(callEngine, FetchHttpClient.layer,
  Layer.succeed(HttpClient.TracerPropagationEnabled,false))
const runtime = ManagedRuntime.make(Layer.mergeAll(VoltaireAbiCodecLive, callEngine,Eip712Live))

export const engine: EnginePort = {
  initial: game => runtime.runPromise(stateAfter(gameRules[game])),
  step: (game, state, seat, data) => runtime.runPromise(play(gameRules[game], state, seat, data)),
  result: async (game, state) => await runtime.runPromise(resultOf(gameRules[game], state)) as ResultCode
}

export const ruleRuntime = runtime
