// The hub operator process. It is the only place the hub account's signing authority exists:
// agent/mcp.mjs, agent/serve.mjs and the Cloudflare Worker never import this file and never see
// ARCADE_OPERATOR_RPC.
//
// CLI: node --import=vibelang/register agent/operator.mjs [--once]
//   ARCADE_PUBLIC_NETWORK  public network config JSON (see network/README.md)
//   ARCADE_RELAY_URL       the hub relay to replay matches from, for example https://host/api
//   ARCADE_OPERATOR_RPC    private Base RPC that holds the hub account unlocked
//   ARCADE_DATA_DIR        directory of the durable run journal (default ~/.tevm-games)
import settleMatch, { BroadcastSettlement, ConfirmSettlement, ProveSettlement } from "../.smithers/flows/settle-match/flow.ts"
import { nodeGameLayer as gameLayer } from "./runtime.mjs"
import { proveTerminalMatch } from "./prove.mjs"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Fiber, Layer, Logger, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpTransport } from "@tevm/effect"
import { Interpreter } from "@smthrs/flow"
import { NodeRuntime } from "@smthrs/platform-node"
import { participant } from "../network/agent.vibe"
import { parseConfig } from "../network/config.vibe"
import { chainLayer } from "../network/lobby.vibe"
import { operator } from "../network/operator.vibe"
import { fetchRelay } from "../network/platform.ts"

const digest = (...values) => createHash("sha256").update(JSON.stringify(values)).digest("hex")

/**
 * Open the operator.
 *
 * @param {object} options
 * @param {string} options.directory  Holds operator-runs.sqlite, the durable journal of settlements.
 * @param {unknown} options.network  Public network config, validated with `parseConfig`.
 * @param {string | ((request: {method: string, path: string, body: string | null}) => Promise<{status: number, body: string}>)} options.relay
 *   The hub relay: its base URL, or a relay function.
 * @param {string} options.signerRpc  Private Base RPC with the hub account unlocked.
 * @param {(outcome: {matchId: string, status: "settled" | "failed", detail: string}) => void} [options.onOutcome]
 * @param {import("effect").Duration.Input} [options.pollInterval]
 * @param {import("effect").Duration.Input} [options.confirmInterval]
 * @param {number} [options.confirmAttempts]
 * @param {object} [options.builtins]  Module hashes of the shipped Lines and Takeaway builds.
 * @param {typeof proveTerminalMatch} [options.prove]  The SP1 prover. Defaults to `proveTerminalMatch`.
 */
export async function openOperator(options) {
  const { directory, signerRpc } = options
  if (typeof signerRpc !== "string" || !/^https?:\/\/\S+$/.test(signerRpc)) throw new Error("The operator needs the URL of its private signer RPC.")
  const config = await Effect.runPromise(parseConfig(options.network))
  const relay = typeof options.relay === "function" ? options.relay : fetchRelay(options.relay)
  const platform = Layer.merge(FetchHttpClient.layer, gameLayer)
  const signer = HttpTransport(signerRpc).pipe(Layer.provide(FetchHttpClient.layer))
  const ops = operator(config, relay, signer, {
    pollInterval: options.pollInterval, confirmInterval: options.confirmInterval, confirmAttempts: options.confirmAttempts
  }, options.builtins)
  const chain = ManagedRuntime.make(chainLayer(config, platform))
  const prove = options.prove ?? proveTerminalMatch
  const witnesses = participant(config, relay, options.builtins)
  // proveTerminalMatch needs only the witness of the canonical stream.
  const proverNetwork = { witness: (game, matchId) => chain.runPromise(witnesses.witness(game, matchId)) }

  const register = Interpreter.layerWithImplementations(settleMatch, Layer.mergeAll(
    ProveSettlement.toLayer(input => Effect.tryPromise(async () =>
      await chain.runPromise(ops.needsProof(input.game, input.matchId, input.head)) ? prove(proverNetwork, input) : "0x")),
    BroadcastSettlement.toLayer(input => Effect.tryPromise(() =>
      chain.runPromise(ops.broadcast(input.game, input.matchId, input.head, input.proof)))),
    ConfirmSettlement.toLayer(input => Effect.tryPromise(() =>
      chain.runPromise(ops.confirm(input.game, input.matchId, input.head, input.txHash))))
  ))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const workspace = join(directory, "operator-workspace")
  await mkdir(workspace, { recursive: true })
  // Its own journal file: the companion host owns runs.sqlite and may run in another process.
  const host = ManagedRuntime.make(NodeRuntime.layerHost({
    filename: join(directory, "operator-runs.sqlite"), workspaceRoot: workspace, owner: { hostId: hostname() }, signals: []
  }, register).pipe(Layer.provideMerge(Layer.succeed(Logger.LogToStderr, true))))
  // One execution per match, head and round. A completed execution replays its recorded steps.
  const settle = (input, round) => host.runPromise(
    settleMatch.execute(input, { executionId: digest("settle", input.matchId, input.head, round) }))
  const report = outcome => options.onOutcome?.(outcome)
  let fiber

  return {
    config,
    /** The hub address, after checking the signer RPC serves Base and holds it. */
    hub: () => chain.runPromise(ops.hubAccount()),
    /** Every opened, unsettled paid game on confirmed Base state. */
    active: () => chain.runPromise(ops.active()),
    /** One pass over all active games. Resolves with the outcome of every terminal match. */
    async sweep() {
      const outcomes = []
      await chain.runPromise(ops.sweep(settle, outcome => { outcomes.push(outcome); report(outcome) }))
      return outcomes
    },
    /** Start polling on the Effect clock. Outcomes go to `onOutcome`. Idempotent. */
    start() { fiber ??= chain.runFork(ops.run(settle, report)) },
    async stop() {
      if (fiber) await Effect.runPromise(Fiber.interrupt(fiber))
      fiber = undefined
    },
    async close() {
      await this.stop()
      await host.dispose()
      await chain.dispose()
    }
  }
}

const cli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (cli) {
  const missing = ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL", "ARCADE_OPERATOR_RPC"].filter(name => !process.env[name])
  if (missing.length) {
    console.error("The operator needs " + missing.join(", ") + ".")
    process.exit(2)
  }
  const live = await openOperator({
    directory: process.env.ARCADE_DATA_DIR || join(homedir(), ".tevm-games"),
    network: JSON.parse(process.env.ARCADE_PUBLIC_NETWORK),
    relay: process.env.ARCADE_RELAY_URL,
    signerRpc: process.env.ARCADE_OPERATOR_RPC,
    onOutcome: outcome => console.log(JSON.stringify(outcome))
  })
  try {
    console.error("Operator for hub " + await live.hub() + " on lobby " + live.config.lobby + ".")
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    await live.close()
    process.exit(1)
  }
  if (process.argv.includes("--once")) {
    const outcomes = await live.sweep()
    await live.close()
    process.exit(outcomes.some(outcome => outcome.status === "failed") ? 1 : 0)
  }
  live.start()
  const stop = async () => { await live.close(); process.exit(0) }
  process.once("SIGINT", stop); process.once("SIGTERM", stop)
}
