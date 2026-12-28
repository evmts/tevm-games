// JavaScript side of the outer ABI of runtime/wasmi.wasm (see runtime/src/lib.rs).
// The browser, the Node agent and the Worker all load the same file through this module.

import { fetchPinned, IntegrityError } from "./pinned.mjs"

export const limits = Object.freeze({ module: 65536, state: 4096, move: 1024 })

/** `op` values of `run`. */
export const ops = Object.freeze({ initial: 0, step: 1, result: 2 })

// Negative statuses of runtime_run, in the order of `Error` in runtime/src/lib.rs.
const reasons = ["module", "input", "rejected", "trap", "output"]
const functions = ["runtime_abi", "runtime_module", "runtime_state", "runtime_data", "runtime_output", "runtime_run"]

/**
 * Compiles the runtime from a compiled module, its bytes, or a pinned URL.
 *
 * A host that fetches the interpreter passes `{ url, integrity }`. The bytes are compiled only
 * when they match the pin, so a changed interpreter never runs a game. There is no unpinned
 * URL form.
 */
export async function compileRuntime(source) {
  if (source instanceof WebAssembly.Module) return source
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) return WebAssembly.compile(source)
  if (source === null || typeof source !== "object" || !("url" in source)) {
    throw new IntegrityError("the game runtime", "a fetched runtime needs { url, integrity }")
  }
  return WebAssembly.compile(await fetchPinned(source.url, source.integrity))
}

function open(module) {
  const exports = new WebAssembly.Instance(module, {}).exports
  if (!(exports.memory instanceof WebAssembly.Memory)) throw new Error("The game runtime exports no memory.")
  for (const name of functions) {
    if (typeof exports[name] !== "function") throw new Error("The game runtime does not export " + name + ".")
  }
  if (exports.runtime_abi() !== 1) throw new Error("Unknown game runtime ABI.")
  return exports
}

/**
 * Loads the runtime and returns its synchronous `run`.
 *
 * `run(module, op, state, seat, data)` returns `{ ok: true, output }` or `{ ok: false, reason }`.
 * Both are deterministic results of the game. It throws only when the runtime itself fails.
 */
export async function loadRuntime(source) {
  const module = await compileRuntime(source)
  if (WebAssembly.Module.imports(module).length) throw new Error("The game runtime must have no imports.")
  let exports = open(module)
  return (game, op, state, seat, data) => {
    // Inputs before the module, the order of `run` in runtime/src/lib.rs.
    if (!Number.isInteger(op) || op < 0 || op > 2 || !Number.isInteger(seat) || seat < 0 || seat > 255 ||
      state.length > limits.state || data.length > limits.move) return { ok: false, reason: "input" }
    if (game.length > limits.module) return { ok: false, reason: "module" }
    exports ??= open(module)
    try {
      // The arenas are static, so their addresses hold even when the memory grows.
      const input = new Uint8Array(exports.memory.buffer)
      input.set(game, exports.runtime_module())
      input.set(state, exports.runtime_state())
      input.set(data, exports.runtime_data())
      const status = exports.runtime_run(game.length, op, state.length, seat, data.length)
      if (status < 0) {
        const reason = reasons[-status - 1]
        if (reason === undefined) throw new Error("Unknown game runtime status " + status + ".")
        return { ok: false, reason }
      }
      const at = exports.runtime_output()
      return { ok: true, output: new Uint8Array(exports.memory.buffer).slice(at, at + status) }
    } catch (error) {
      // A trap leaves the instance in an unknown state. The next call starts a new one.
      exports = undefined
      throw error
    }
  }
}
