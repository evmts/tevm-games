// One entry point for a host: bytes in, an audited verdict or a stated reason out, then moves.
import { Declined, audit, createSearch, linkedExecutor, moveSizeOf, opening } from "./oracle.mjs"

const EMPTY = new Uint8Array(0)

/**
 * `verdict` is set only after a complete search that the shipped interpreter then agreed with.
 * Otherwise `why` says what stopped it, and `reply` falls back to tree search where that is possible.
 */
export function judge(run, kernel, bytes, { nodes, onSlice, slice = 10_000, solveMs = 4000 } = {}) {
  const start = opening(run, bytes)
  const moveSize = moveSizeOf(run, bytes, start)
  const began = performance.now()
  const more = count => { onSlice?.(count); return performance.now() - began < solveMs }
  let solved = null, why = null, search = null, checked = null
  try {
    solved = createSearch(kernel, linkedExecutor(bytes)).solve(start, { nodes, moveSize, slice, onSlice: more })
    if (solved) checked = audit(run, bytes, solved)
    else why = `the game was not solved within ${solveMs / 1000} seconds`
  } catch (error) {
    if (!(error instanceof Declined)) throw error
    solved = null
    why = error.message
  }
  const step = (state, seat, move) => run(bytes, 1, state, seat, move)
  return {
    start, moveSize, why, step,
    verdict: solved && { winner: solved.verdict, first: solved.describe(0).seat, plies: solved.plies, positions: solved.positions, stuck: solved.stuck, line: checked.line, checks: checked.calls },
    result: state => { const r = run(bytes, 2, state, 0, EMPTY); return r.ok ? r.output[0] : -1 },
    /** Every one-byte move the interpreter accepts, with its exact value when the game is solved. */
    options(state) {
      const known = solved?.advise(state)
      if (known) return known.options.map(o => ({ move: o.move, seat: known.seat, value: o.value, depth: o.depth }))
      if (moveSize !== 1) return []
      const found = []
      for (let seat = 0; seat < 2; seat++) for (let m = 0; m < 256; m++) if (step(state, seat, Uint8Array.of(m)).ok) found.push({ move: Uint8Array.of(m), seat })
      return found
    },
    /** The opponent's move. It is played through the shipped interpreter before it is returned. */
    reply(state, milliseconds = 250) {
      const known = solved?.advise(state)
      let pick = known && { move: known.move, seat: known.seat, exact: true }
      if (!pick) {
        search ??= createSearch(kernel, linkedExecutor(bytes)).searcher({ moveSize, stateSize: Math.max(16, state.length + 8) })
        pick = { ...search(state, milliseconds, 1 + Math.floor(Math.random() * 1e9)), exact: false }
      }
      if (!pick.move) return null
      const next = step(state, pick.seat, pick.move)
      if (!next.ok) throw new Declined("the interpreter refuses the opponent's move")
      return { ...pick, state: next.output }
    }
  }
}

export function sentence(verdict) {
  const { winner, first, plies, stuck } = verdict
  const who = winner === 3 ? "Fair: with best play neither player can force a win." :
    `One-sided: whoever moves ${winner - 1 === first ? "first" : "second"} always wins with best play, in at most ${plies} ${plies === 1 ? "move" : "moves"}.`
  return stuck ? `${who} Warning: ${stuck} ${stuck === 1 ? "position leaves" : "positions leave"} nobody able to move, so a match can get stuck.` : who
}
