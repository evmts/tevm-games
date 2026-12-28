// Arcade games as sync rules. States and moves are lower-case hex, so a log is plain JSON.

const bytesOf = (hex) => Uint8Array.from(hex.slice(2).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
const hexOf = (bytes) => "0x" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

/**
 * `run(module, op, state, seat, move)` is what `loadRuntime` in runtime/host.mjs returns, and
 * `module` is the game's bytes. `result(state)` is 0 running, 1 seat 0 won, 2 seat 1 won, 3 draw.
 */
export function wasmRules(run, module) {
  const empty = new Uint8Array(0)
  const first = run(module, 0, empty, 0, empty)
  if (!first.ok) throw new Error(`This game does not start (${first.reason}).`)
  return {
    initial: hexOf(first.output),
    step(state, seat, data) {
      if (typeof data !== "string" || !/^0x(?:[0-9a-f]{2})*$/.test(data)) return { ok: false, reason: "The move is not hex." }
      const next = run(module, 1, bytesOf(state), seat, bytesOf(data))
      return next.ok ? { ok: true, state: hexOf(next.output) } : { ok: false, reason: "The game refused this move." }
    },
    result(state) {
      const outcome = run(module, 2, bytesOf(state), 0, empty)
      if (!outcome.ok) throw new Error(`This game cannot score a state (${outcome.reason}).`)
      return outcome.output[0]
    }
  }
}
