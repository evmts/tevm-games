// node bench/run.mjs solve [game] | strength [ms per move] [pairs]     Prints one JSON object per row.
import { audit, createSearch, linkedExecutor, moveSizeOf, opening } from "../src/oracle.mjs"
import { shipped, snapshot, reuse } from "../src/baselines.mjs"
import { games, kernels, run } from "../src/load.mjs"

const arms = {
  shipped: bytes => createSearch(kernels.host, shipped(run, bytes)),
  snapshot: bytes => createSearch(kernels.host, snapshot(bytes)),
  reuse: bytes => createSearch(kernels.host, reuse(bytes)),
  linked: bytes => createSearch(kernels.linked, linkedExecutor(bytes))
}
const median = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1]
const row = value => console.log(JSON.stringify(value))

function digest(solved) {
  let h = 0n
  for (let n = 0; n < solved.positions; n++) {
    const { value, depth, seat } = solved.describe(n)
    for (const b of [...solved.position(n), value, depth & 255, value === 3 && depth === 0 ? 0 : seat]) h = (h * 1099511628211n + BigInt(b) + 1n) & 0xffffffffffffffffn
  }
  return h.toString(16)
}

function timed(arm, bytes, limit) {
  const state = opening(run, bytes)
  const began = performance.now()
  const search = arms[arm](bytes)
  let positions = 0
  const solved = search.solve(state, { slice: arm === "shipped" ? 5 : 2000, onSlice: () => { positions += arm === "shipped" ? 5 : 2000; return performance.now() - began < limit } })
  const ms = performance.now() - began
  return solved ? { ms, positions: solved.positions, calls: search.calls(), digest: digest(solved) } : { ms, positions, calls: search.calls(), partial: true }
}

if (process.argv[2] === "solve") {
  for (const [name, plan] of Object.entries({
    takeaway: { linked: 9, reuse: 9, snapshot: 9, shipped: 3 }, lines: { linked: 9, reuse: 9, snapshot: 5, shipped: 1 }, "thaw-5x2": { linked: 5, reuse: 3, snapshot: 1, shipped: 1 }
  })) {
    if (process.argv[3] && process.argv[3] !== name) continue
    const results = {}
    const total = Math.max(...Object.values(plan))
    for (let i = 0; i < total; i++) for (const [arm, reps] of Object.entries(plan)) if (i < reps) (results[arm] ??= []).push(timed(arm, games[name], name === "thaw-5x2" && arm in { shipped: 1, snapshot: 1 } ? 20_000 : 240_000))
    const truth = results.linked[0]
    // A stopped arm is projected from the calls the same host kernel makes when it finishes. The linked
    // kernel makes about half as many, because it can prove that a seat has no moves.
    for (const [arm, rs] of Object.entries(results)) {
      const ms = median(rs.map(r => r.ms)), one = rs[0]
      row({ game: name, arm, runs: rs.length, ms: +ms.toFixed(2), min: +Math.min(...rs.map(r => r.ms)).toFixed(2), max: +Math.max(...rs.map(r => r.ms)).toFixed(2),
        nsPerCall: +(ms * 1e6 / one.calls).toFixed(1), positions: one.positions, calls: one.calls,
        ...(one.partial ? { stopped: true, projectedSeconds: +(results.reuse[0].calls / one.calls * ms / 1000).toFixed(0) } : { sameTable: rs.every(r => r.digest === truth.digest) }) })
    }
    const audited = []
    for (let i = 0; i < 5; i++) {
      const began = performance.now(), state = opening(run, games[name])
      const solved = arms.linked(games[name]).solve(state, { moveSize: moveSizeOf(run, games[name], state) })
      audit(run, games[name], solved)
      audited.push(performance.now() - began)
    }
    row({ game: name, arm: "linked + interpreter audit", runs: 5, ms: +median(audited).toFixed(1), max: +Math.max(...audited).toFixed(1) })
  }
}

if (process.argv[2] === "strength") {
  // Same tree search, same milliseconds per move, on a 25-cell game too large to solve. Each random
  // two-ply opening is played twice with seats swapped. The shipped interpreter referees every move.
  const bytes = games["thaw-5x5"], think = +(process.argv[3] ?? 100), pairs = +(process.argv[4] ?? 20)
  let seed = 11
  const random = n => { seed = Math.imul(seed, 1103515245) + 12345 | 0; return (seed >>> 8) % n }
  for (const rival of ["shipped", "snapshot", "linked"]) {
    const players = [arms.linked(bytes).searcher(), arms[rival](bytes).searcher()]
    const playouts = [[], []], score = { win: 0, draw: 0, loss: 0 }, slowest = [0, 0]
    let pairPoints = []
    for (let p = 0; p < pairs; p++) {
      const first = random(25), second = (first + 1 + random(24)) % 25
      let points = 0
      for (const seats of [[0, 1], [1, 0]]) {
        let state = run(bytes, 1, run(bytes, 1, opening(run, bytes), 0, Uint8Array.of(first)).output, 1, Uint8Array.of(second)).output
        let turn = 0, code = 0
        while (code === 0) {
          const who = seats[turn % 2]
          const reply = players[who](state, think, random(1 << 20))
          if (turn < 12) playouts[who].push(reply.playouts)
          slowest[who] = Math.max(slowest[who], reply.milliseconds)
          const next = run(bytes, 1, state, reply.seat, reply.move)
          if (!next.ok || reply.seat !== turn % 2) throw new Error("illegal move by player " + who)
          state = next.output
          code = run(bytes, 2, state, 0, new Uint8Array(0)).output[0]
          turn++
        }
        const winner = code === 3 ? null : seats[code - 1]
        score[winner === null ? "draw" : winner === 0 ? "win" : "loss"]++
        points += winner === null ? 0.5 : winner === 0 ? 1 : 0
      }
      pairPoints.push(points / 2)
    }
    const mean = pairPoints.reduce((a, b) => a + b, 0) / pairs
    const error = Math.sqrt(pairPoints.reduce((a, b) => a + (b - mean) ** 2, 0) / (pairs - 1) / pairs)
    row({ game: "thaw-5x5", player: "linked", rival, think, games: pairs * 2, ...score, share: +mean.toFixed(3), ci95: +(1.96 * error).toFixed(3),
      playouts: playouts.map(median), slowestMove: slowest.map(x => +x.toFixed(1)) })
  }
}
