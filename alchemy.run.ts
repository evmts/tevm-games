import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect, Layer } from "effect"
import { OPENINGS } from "./worker/openings.ts"

const state = Layer.unwrap(Effect.gen(function* () {
  return (yield* Alchemy.ALCHEMY_DEV) ? Alchemy.localState() : Cloudflare.state()
})).pipe(Layer.orDie)

export default Alchemy.Stack("tevm-games", { providers: Cloudflare.providers(), state }, Effect.gen(function* () {
  const network = yield* Config.String("ARCADE_PUBLIC_NETWORK").pipe(Config.withDefault(""))
  const site = yield* Cloudflare.Worker("TevmGames", {
    main: "./worker-dist/worker.mjs",
    // Publish the same precompiled ESM and WASM modules that pass the workerd suite.
    bundle: false,
    compatibility: { date: "2026-10-01" },
    assets: { directory: "./dist", runWorkerFirst: ["/api/*","/downloads/*","/play/*"] },
    env: { NETWORK: network, MATCHES: Cloudflare.DurableObject("GameHub"), TABLES: Cloudflare.DurableObject("GuestTable"), CONVERSATIONS: Cloudflare.DurableObject("ArcadeConversations"),
      OPENINGS: Cloudflare.RateLimit("OPENINGS", { namespaceId: 8453001, simple: OPENINGS }) }
  })
  return { url: site.url }
}))
