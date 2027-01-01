// Original and candidate settlement of the same matches. Gas is whole-transaction gas under Prague
// rules (intrinsic, calldata floor and refunds included). Bytes are calldata, which drives Base's
// separate L1 data fee; that fee is not modelled.
import { cpus } from "node:os"
import { createEVM } from "@ethereumjs/evm"
import { compile, request } from "./aot.mjs"
import { modules, pack, play, wasmi } from "./harness.mjs"
import { accounts, arcade, matches } from "./table.mjs"
import { original } from "./original.mjs"
import { base, gameModule, op } from "./runtime.mjs"

const show = (title, rows) => { console.log("\n" + title); console.table(rows) }
const check = out => { if (!out.ok) throw new Error("reverted: " + (out.reason ?? out.output)); return out }

const table = await arcade()
show("One-time deployment", [
  { contract: "PlayerSettlement", gas: table.settle.gas },
  ...Object.entries(table.published).flatMap(([name, game]) => [
    { contract: name + " WasmGame (original)", gas: game.rules.gas, "code bytes": game.module.length },
    { contract: name + " referee (candidate)", gas: game.referee.gas, "code bytes": game.compiled.code.length },
  ]),
])

const zk = await original()
const proved = check(await zk.settle(zk.f.hub))

// The first settlement of a lobby also creates two credit slots. The fixture is always a first
// settlement, so the same one-off cost is measured on trust settlements and subtracted.
const settleOnce = async () => {
  const { id, opening } = await table.open("lines")
  return check(await table.hubSettle(accounts.hub, id, await play(opening, modules.lines, matches.lines[5]))).gas
}
const firstTime = await settleOnce() - await settleOnce()
const steady = proved.gas - firstTime

const rows = []
for (const [name, games] of Object.entries(matches)) for (const [length, moves] of Object.entries(games)) {
  const { id, opening, create, join } = await table.open(name)
  const match = await play(opening, modules[name], moves)
  const claim = check(await table.claim(table.seats[0], id, name, pack(match.events)))
  const hub = check(await table.hubSettle(accounts.hub, id, match))
  rows.push({ match: `${name}, ${length} moves`, create: create.gas, join: join.gas, "hub settle (trust)": hub.gas, "hub settle (Zk proof)": steady,
    "player claim": claim.gas, "claim / Zk": (claim.gas / steady).toFixed(2), "claim bytes": claim.bytes })
}
show(`Settlement gas. Zk column: committed 1-move fixture, ${proved.bytes} bytes, measured ${proved.gas} less ${firstTime} first-settlement cost.
The proof check does not depend on the match, so the same number applies to every row.`, rows)

// Adverse: a synthetic counter game with long matches and with states up to the 4,096-byte limit.
const counter = (size, turns) => gameModule({
  initial: op.const(size),
  step: [...op.const(base), ...op.const(base), ...op.load(0x2f, 1), ...op.const(1), ...op.add, ...op.store(0x3b, 1), ...op.get(0)],
  result: [...op.const(base), ...op.load(0x2f, 1), ...op.const(turns), 0x4f],
})
const adverse = []
for (const [size, turns] of [[8, 9], [8, 50], [8, 200], [8, 600], [512, 50], [4096, 9], [4096, 50]]) {
  const long = await arcade({ long: counter(size, turns) })
  const { id, opening } = await long.open("long")
  const match = await play(opening, long.published.long.module, Array.from({ length: turns }, (_, turn) => [turn % 2, 0]))
  const claim = await long.claim(long.seats[0], id, "long", pack(match.events))
  adverse.push({ "state bytes": size, moves: turns, claim: claim.ok ? claim.gas : claim.reason, "gas per move": claim.ok ? Math.round(claim.gas / turns) : "", bytes: claim.bytes, "claim / Zk": claim.ok ? (claim.gas / steady).toFixed(2) : "" })
}
show("Adverse: long matches and large states (30,000,000 gas limit)", adverse)

const evm = await createEVM()
const ablation = []
for (const [name, module] of Object.entries(modules)) for (const [layout, options] of [["workspace ceiling", {}], ["full 128 KiB", { ceiling: 131072 }]]) {
  const { code } = compile(module, options)
  const state = wasmi(module, 0, new Uint8Array(0), 0, new Uint8Array(0)).output
  const gas = async (...call) => Number((await evm.runCode({ code, data: request(...call), gasLimit: 1_000_000n })).executionGasUsed)
  ablation.push({ game: name, layout, initial: await gas(0), step: await gas(1, state, 0, [1]), result: await gas(2, state) })
}
show("Referee gas per call, by memory layout", ablation)

const times = {}
const time = (name, work, runs) => {
  const samples = []
  for (let n = 0; n < runs; n++) { const from = performance.now(); work(); samples.push(performance.now() - from) }
  samples.sort((a, b) => a - b)
  times[name] = { "median ms": +samples[runs >> 1].toFixed(2), "p95 ms": +samples[Math.floor(runs * 0.95)].toFixed(2), runs }
}
for (const [name, module] of Object.entries(modules)) time(`compile the ${name} referee to check its code hash`, () => compile(module), 200)
show(`Client time on ${cpus()[0].model}, ${cpus().length} vCPU, Node ${process.version}`, times)
