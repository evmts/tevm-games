// node experiments/PORT-4020/judge-cli.mjs <game.wasm | lines | takeaway | thaw-5x2 | thaw-5x5>
import { readFileSync } from "node:fs"
import { judge, sentence } from "./src/judge.mjs"
import { games, kernels, run } from "./src/load.mjs"

const name = process.argv[2] ?? "takeaway"
const bytes = games[name] ?? new Uint8Array(readFileSync(name))
const began = performance.now()
const game = judge(run, kernels.linked, bytes, { solveMs: 60_000 })
const hex = move => Buffer.from(move).toString("hex")
console.log(`${name}: ${game.verdict ? sentence(game.verdict) : "No verdict: " + game.why + "."}`)
if (game.verdict) console.log(`${game.verdict.positions} positions, ${game.verdict.checks} interpreter checks, best play ${game.verdict.line.map(hex).join(" ")}`)
console.log(`${(performance.now() - began).toFixed(0)} ms`)
