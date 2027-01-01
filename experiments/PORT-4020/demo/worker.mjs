import { loadRuntime } from "../../../runtime/host.mjs"
import { judge, sentence } from "../src/judge.mjs"

let run, kernel, game
const handlers = {
  async boot({ runtime, linked }) { run = await loadRuntime(runtime); kernel = await WebAssembly.compile(linked) },
  open({ bytes }) {
    const began = performance.now()
    game = judge(run, kernel, bytes, { onSlice: count => { postMessage({ progress: count }) } })
    return { start: game.start, verdict: game.verdict, text: game.verdict ? sentence(game.verdict) : null, why: game.why, milliseconds: performance.now() - began }
  },
  view({ state }) { return { result: game.result(state), options: game.options(state) } },
  play({ state, seat, move }) { const r = game.step(state, seat, move); return r.ok ? r.output : null },
  reply({ state }) { const began = performance.now(); return { ...game.reply(state), milliseconds: performance.now() - began } }
}
onmessage = async ({ data }) => {
  try { postMessage({ id: data.id, value: await handlers[data.call](data) }) } catch (error) { postMessage({ id: data.id, error: error.message }) }
}
