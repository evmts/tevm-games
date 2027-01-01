// A perfect or strong opponent, and a fairness verdict, for any published game module.
// `run` is the repository's own runtime/host.mjs executor. It stays the authority: it accepts the
// module, it supplies the opening position, and it replays what this file claims before a person sees it.
import { Declined, budget, instrument } from "./instrument.mjs"

export { Declined }
const EMPTY = new Uint8Array(0)
const reasons = { 2: "the game has more positions than the search budget", 3: "both seats can move in the same position", 4: "the game reports an invalid result", 5: "a position is longer than 512 bytes" }

/** What the shipped interpreter says about the module: its opening position, or an error. */
export function opening(run, bytes) {
  const first = run(bytes, 0, EMPTY, 0, EMPTY)
  if (!first.ok) throw new Declined("the interpreter refuses this module: " + first.reason)
  return first.output
}

const moveBytes = (move, size) => Uint8Array.from({ length: size }, (_, i) => move >> (8 * i) & 255)

/** Links the search kernel to the instrumented game. */
export function linkedExecutor(bytes) {
  // game_buffer() is read from an uninstrumented instance. It takes no input.
  const buffer = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports.game_buffer()
  const [plain, watched] = [false, true].map(watch => new WebAssembly.Instance(new WebAssembly.Module(instrument(bytes, buffer, watch)), {}).exports)
  const game = { ...plain, step: plain.game_step, result: plain.game_result }
  return { imports: { game, watched }, buffer, starved: () => plain.starved() === 1 || watched.starved() === 1 }
}

export function createSearch(kernelModule, executor) {
  let kernel
  const memory = () => kernel.memory.buffer
  const imports = typeof executor.imports === "function" ? executor.imports(memory) : executor.imports
  const open = () => {
    kernel = new WebAssembly.Instance(kernelModule, imports).exports
    kernel.configure(executor.buffer ?? 0)
    return kernel
  }
  const put = state => new Uint8Array(memory(), kernel.io.value, state.length).set(state)
  const word = (symbol, type, index) => {
    const at = new Uint32Array(memory(), kernel[symbol].value, 1)[0]
    return new type(memory(), at + index * type.BYTES_PER_ELEMENT, 1)[0]
  }
  const count = symbol => new Uint32Array(memory(), kernel[symbol].value, 1)[0]
  const trapped = error => {
    // Any other failure, a stack overflow included, may differ from the interpreter: decline it.
    if (!(error instanceof WebAssembly.RuntimeError)) throw new Declined("a call failed: " + error.message)
    if (executor.starved()) throw new Declined("a call needs more than " + budget + " units of work")
  }

  /** Enumerates and solves the whole game. Throws `Declined` rather than return a doubtful verdict. */
  function solve(state, { nodes = 1_000_000, edges = nodes * 12, moveSize = 1, slice = 0, onSlice } = {}) {
    if (state.length > 512) throw new Declined(reasons[5])
    open()
    if (kernel.setup(nodes, edges, nodes * Math.max(8, Math.min(state.length + 4, 64)), moveSize) !== 0) throw new Declined("not enough memory")
    put(state)
    if (kernel.start(state.length) !== 0) throw new Declined(reasons[2])
    let traps = 0
    for (;;) {
      let status
      try { status = kernel.expand(slice || 0xffffffff) } catch (error) {
        trapped(error)
        traps++
        if (!kernel.skip()) throw new Declined(reasons[4])
        continue
      }
      if (status === 1) break
      if (status !== 0) throw new Declined(reasons[status])
      if (onSlice && onSlice(count("nodes")) === false) return null
    }
    const verdict = kernel.solve()
    if (verdict < 0) throw new Declined("not enough memory")
    const describe = n => ({ value: word("value", Uint8Array, n), depth: word("depth", Uint16Array, n), seat: word("mover", Uint8Array, n) })
    const locate = position => { if (position.length > 512) return -1; put(position); return kernel.lookup(position.length) }
    const edgeRange = n => [word("first", Uint32Array, n), word("first", Uint32Array, n + 1)]
    return {
      verdict, plies: describe(0).depth, positions: count("nodes"), edges: count("edges"),
      terminals: count("terminals"), stuck: count("stuck"), traps, moveSize,
      position: n => { const size = kernel.read(n); return new Uint8Array(memory(), kernel.io.value, size).slice() },
      describe,
      moves: n => {
        const [from, to] = edgeRange(n)
        return Array.from({ length: to - from }, (_, i) => ({ move: word("move", Uint16Array, from + i), to: word("child", Uint32Array, from + i) }))
      },
      /** The best reply to any reachable position, with every alternative's true value. */
      advise(position) {
        const n = locate(position)
        if (n < 0) return null
        const e = kernel.best(n)
        const options = this.moves(n).map(({ move, to }) => ({ move: moveBytes(move, moveSize), ...describe(to), seat: undefined }))
        return { ...describe(n), move: e < 0 ? null : moveBytes(word("move", Uint16Array, e), moveSize), options }
      }
    }
  }

  /** Tree search for games past the budget. Returns a strong move, never a verdict. */
  function searcher({ nodes = 300_000, moveSize = 1, stateSize = 64 } = {}) {
    open()
    if (kernel.mcts_setup(nodes, nodes * stateSize, moveSize) !== 0) throw new Declined("not enough memory")
    return (state, milliseconds, seed = 1, iterations = Infinity) => {
      const began = performance.now()
      put(state)
      if (kernel.mcts_start(state.length, seed) !== 0) throw new Declined(reasons[4])
      let step = 1
      try {
        while (count("playouts") < iterations) {
          const before = performance.now()
          if (!kernel.mcts_run(Math.min(step, iterations - count("playouts")))) break
          const now = performance.now()
          if (now - began >= milliseconds) break
          if (now - before < milliseconds / 50) step *= 2
          else if (now - before > milliseconds / 20 && step > 1) step >>= 1
        }
      } catch (error) { trapped(error); throw new Declined("the game traps during search") }
      if (count("broken")) throw new Declined("the game breaks its own rules during search")
      const best = kernel.mcts_best()
      return { move: best < 0 ? null : moveBytes(best & 0xffff, moveSize), seat: best < 0 ? null : best >> 16, playouts: count("playouts"), milliseconds: performance.now() - began }
    }
  }
  return { solve, searcher, calls: () => Number(new BigUint64Array(memory(), kernel.calls.value, 1)[0]) }
}

/** The shortest move length the opening position accepts, asked of the shipped interpreter. */
export function moveSizeOf(run, bytes, state) {
  const result = run(bytes, 2, state, 0, EMPTY)
  if (!result.ok || result.output[0] !== 0) throw new Declined("the opening position is not playable")
  for (let seat = 0; seat < 2; seat++) for (let m = 0; m < 256; m++) if (run(bytes, 1, state, seat, Uint8Array.of(m)).ok) return 1
  for (let seat = 0; seat < 2; seat++) if (run(bytes, 1, state, seat, EMPTY).ok) return 0
  return 2
}

/**
 * Replays the solver's claims on the shipped interpreter: the principal line, plus `samples` random
 * positions with all 512 one-byte moves each, plus moves of other lengths the search did not try.
 * One disagreement withdraws the verdict.
 */
export function audit(run, bytes, solved, { samples = 24, random = Math.random } = {}) {
  const fail = why => { throw new Declined("the interpreter disagrees with the search: " + why) }
  const equal = (x, y) => x.length === y.length && x.every((b, i) => b === y[i])
  let calls = 0
  const step = (state, seat, move) => { calls++; return run(bytes, 1, state, seat, move) }
  const check = n => {
    const state = solved.position(n), { value, depth, seat } = solved.describe(n)
    calls++
    const code = run(bytes, 2, state, 0, EMPTY)
    if (!code.ok) fail("result")
    const over = code.output[0] !== 0
    if (over !== (depth === 0 && value === code.output[0] && solved.moves(n).length === 0)) fail("result")
    return { state, seat, over }
  }
  let n = 0
  const line = []
  while (line.length < 4096) {
    const { state, seat, over } = check(n)
    if (over) break
    const { move } = solved.advise(state)
    if (move === null) break
    const next = step(state, seat, move)
    if (!next.ok) fail("a move on the principal line is refused")
    line.push(move)
    const size = move.reduce((v, b, i) => v | b << (8 * i), 0)
    const edge = solved.moves(n).find(x => x.move === size)
    if (!equal(next.output, solved.position(edge.to))) fail("a move leads elsewhere")
    n = edge.to
    if (solved.describe(0).value === 3 && line.length >= 256) break
  }
  for (let i = 0; i < samples; i++) {
    const at = Math.floor(random() * solved.positions)
    const { state, seat, over } = check(at)
    if (over) continue
    const listed = new Set(solved.moves(at).map(x => key(solved.position(x.to))))
    const reached = new Set()
    if (solved.moveSize === 1) for (let s = 0; s < 2; s++) for (let m = 0; m < 256; m++) {
      const next = step(state, s, Uint8Array.of(m))
      if (next.ok) { if (s !== seat) fail("a seat moves out of turn"); reached.add(key(next.output)) }
    }
    if (solved.moveSize === 1 && (listed.size !== reached.size || [...reached].some(x => !listed.has(x)))) fail("the legal moves differ")
    for (const size of [0, 1, 2, 3, 4, 8]) if (size !== solved.moveSize) for (let s = 0; s < 2; s++) for (let t = 0; t < 4; t++) {
      const next = step(state, s, Uint8Array.from({ length: size }, () => t ? Math.floor(random() * 256) : 0))
      if (next.ok && !listed.has(key(next.output))) fail("the game also takes moves of " + size + " bytes")
    }
  }
  return { calls, line }
}
const key = bytes => String.fromCharCode(...bytes)
