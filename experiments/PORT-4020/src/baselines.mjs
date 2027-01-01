// The same search kernel, driven by the executors available today. Used only for comparison.
const EMPTY = new Uint8Array(0)

/** Every call through the shipped wasmi interpreter, as the product does now. */
export const shipped = (run, bytes) => through((op, state, seat, move) => { const r = run(bytes, op, state, seat, move); return r.ok ? r.output : null })

/** Best sound option on the current stack: one V8 instance, its 128 KiB memory restored from a copy before each call. */
export function snapshot(bytes) {
  const x = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports
  const at = x.game_buffer(), memory = new Uint8Array(x.memory.buffer), pristine = memory.slice()
  return through((op, state, seat, move) => {
    memory.set(pristine)
    memory.set(state, at)
    if (op === 2) { const code = x.game_result(state.length); return code >= 0 ? Uint8Array.of(code) : null }
    memory.set(move, at + 4096)
    let size
    try { size = x.game_step(state.length, seat, move.length) } catch { return null }
    return size < 0 || size > 4096 ? null : memory.subarray(at, at + size)
  })
}

/** Fast but unsound: one V8 instance, nothing restored. A game that keeps notes between calls fools it. */
export function reuse(bytes) {
  const x = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports
  const at = x.game_buffer(), memory = new Uint8Array(x.memory.buffer)
  return through((op, state, seat, move) => {
    memory.set(state, at)
    if (op === 2) { const code = x.game_result(state.length); return code >= 0 ? Uint8Array.of(code) : null }
    memory.set(move, at + 4096)
    let size
    try { size = x.game_step(state.length, seat, move.length) } catch { return null }
    return size < 0 || size > 4096 ? null : memory.subarray(at, at + size)
  })
}

function through(call) {
  let held = EMPTY
  const move = new Uint8Array(4)
  return {
    starved: () => false,
    imports: memory => ({ host: {
      load(at, size) { held = new Uint8Array(memory(), at, size).slice() },
      attempt(seat, size, word, to) {
        for (let i = 0; i < size; i++) move[i] = word >> (8 * i)
        const next = call(1, held, seat, move.subarray(0, size))
        if (next === null) return -1
        if (next.length > 512) return -100
        new Uint8Array(memory(), to, next.length).set(next)
        return next.length
      },
      result(at, size) { const out = call(2, new Uint8Array(memory(), at, size).slice(), 0, EMPTY); return out === null ? -1 : out[0] }
    } })
  }
}
