import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Layer, ManagedRuntime } from "effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Eip712Live } from "voltaire-effect/crypto"
import { nodeGameLayer } from "../../agent/runtime.mjs"
import { resultOf, stateAfter } from "../../channel/Rules.vibe"
import { decode, optionsOf } from "../../src/games.ts"
import { guestTables } from "../../src/guest.ts"
import { moduleId, play } from "../../src/player.vibe"

const artifacts = JSON.parse(await readFile(new URL("../../generated/games.json", import.meta.url), "utf8"))
const runtime = ManagedRuntime.make(Layer.mergeAll(VoltaireAbiCodecLive, Eip712Live, nodeGameLayer))
export const run = effect => runtime.runPromise(effect)
export const games = Object.fromEntries(await Promise.all(Object.entries(artifacts).map(async ([name, rules]) =>
  [name, { rules, hash: await run(moduleId(rules.runtime)) }])))
export const moduleBytes = game => Buffer.from(games[game].rules.runtime.slice(2), "hex")
export const engine = {
  initial: game => run(stateAfter(games[game].rules)),
  step: (game, state, seat, data) => run(play(games[game].rules, state, seat, data)),
  result: (game, state) => run(resultOf(games[game].rules, state))
}

/** The legal moves after `events`, from the rules rather than from the test. */
export async function legal(game, events) {
  let state = await engine.initial(game)
  for (const event of events) state = (await engine.step(game, state, event.seat, event.moveData)).state
  return { seat: decode(game, state).turn, moves: optionsOf(game, decode(game, state)), result: await engine.result(game, state) }
}

/**
 * One browser: its storage, its network and the host behind it. `fault(method, path)` may
 * return "before" (the request never arrives) or "after" (the answer never returns).
 */
export function device(handle, storage = new Map()) {
  const wakes = new Set()
  let ended = false
  const self = {
    storage, fault: () => null, requests: [],
    wake() { for (const listener of [...wakes]) listener() },
    /** Close the page: a sender that still retries gets a final answer and stops. */
    end() { ended = true; self.wake() }
  }
  self.port = guestTables({
    run, games,
    storage: { get: key => storage.get(key) ?? null, set: (key, value) => value === null ? storage.delete(key) : storage.set(key, value) },
    random: bytes => new Uint8Array(randomBytes(bytes)),
    onWake(listener) { wakes.add(listener); return () => wakes.delete(listener) },
    async request(method, path, body, signal) {
      self.requests.push(method + " " + path.replace(/0x[0-9a-f]{32}/, "ID"))
      if (ended) return { status: 410, body: '{"code":"ended","message":"This page is closed."}' }
      const fault = self.fault(method, path)
      if (fault === "before") throw new TypeError("network down")
      const answer = (self.reroute ?? handle)({ method, path, body: body === undefined ? null : JSON.stringify(body) })
      const reply = await Promise.race([answer, new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
      })])
      if (fault === "after" || self.fault(method, path) === "after") throw new TypeError("answer lost")
      return reply
    }
  })
  return self
}

/** Follow a table and resolve once `until(stream)` holds. */
export function follow(port, matchId) {
  let latest, waiting = []
  const errors = []
  const stop = port.watch(matchId, stream => {
    latest = stream
    waiting = waiting.filter(entry => !entry.until(stream) || (entry.resolve(stream), false))
  }, error => { errors.push(error) })
  return {
    stop, errors, latest: () => latest,
    when: until => latest && until(latest) ? Promise.resolve(latest) : new Promise(resolve => waiting.push({ until, resolve }))
  }
}

export const byte = move => "0x" + move.toString(16).padStart(2, "0")
