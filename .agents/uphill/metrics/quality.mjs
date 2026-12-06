// Uphill metrics for evmts/tevm-games. Usage: node quality.mjs <category>
// Appends one line per measurement to $UPHILL_METRICS:
//   <metric> <value>                      a count or a percentage
//   <metric> <file> pass|fail [note "…"]  a check on one file

import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"

const out = process.env.UPHILL_METRICS
if (!out) {
  console.error("UPHILL_METRICS is not set")
  process.exit(1)
}
const lines = []
const quote = text => JSON.stringify(text)
const check = (metric, file, problem) =>
  lines.push(problem ? `${metric} ${file} fail note ${quote(problem)}` : `${metric} ${file} pass`)

function walk(directory, keep, found = []) {
  if (!existsSync(directory)) return found
  for (const entry of readdirSync(directory).sort()) {
    if (entry === "node_modules" || entry === ".lake" || entry.startsWith(".jj") || entry === ".git") continue
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) walk(path, keep, found)
    else if (keep(path)) found.push(path)
  }
  return found
}

/** Lean source with comments and strings blanked, keeping line numbers. */
function leanCode(source) {
  let code = ""
  let depth = 0
  for (let i = 0; i < source.length; i++) {
    const two = source.slice(i, i + 2)
    if (two === "/-") { depth++; code += "  "; i++; continue }
    if (depth > 0 && two === "-/") { depth--; code += "  "; i++; continue }
    code += depth > 0 && source[i] !== "\n" ? " " : source[i]
  }
  return code.split("\n").map(line => line.replace(/--.*$/, "").replace(/"(?:\\.|[^"\\])*"/g, '""'))
}

function verification() {
  let theorems = 0
  for (const file of walk("verify/lean", path => path.endsWith(".lean"))) {
    let problem = null
    leanCode(readFileSync(file, "utf8")).forEach((line, index) => {
      if (file.includes("TevmGamesVerify") && /^\s*theorem\s+/.test(line)) theorems++
      const hit = /\b(sorry|admit|native_decide)\b/.exec(line) ?? /^\s*(axiom)\s+/.exec(line)
      if (hit && !problem) problem = `line ${index + 1}: ${hit[1]}`
    })
    check("lean-no-sorry", file, problem)
  }
  lines.push(`lean-theorems ${theorems}`)
  const proofs = existsSync("verify/smt/proofs")
    ? readdirSync("verify/smt/proofs").filter(name => name.endsWith(".smt2")).length : 0
  lines.push(`smt-proofs ${proofs}`)
  const pins = existsSync("verify/smt/model_pins.json")
    ? Object.keys(JSON.parse(readFileSync("verify/smt/model_pins.json", "utf8"))).length : 0
  lines.push(`smt-source-pins ${pins}`)
}

function safety() {
  const scan = JSON.parse(execFileSync("python3", ["scripts/check-memory-audit.py", "--dump-json"], { encoding: "utf8" }))
  for (const file of ["games/abi.zig", "games/lines.zig", "games/takeaway.zig"]) {
    const heap = Object.entries(scan).filter(([key, ops]) => key.startsWith(file + "::") && (ops.heap || ops.free))
    check("games-heap-free", file, heap.length ? `${heap[0][0].split("::")[1]} uses the heap` : null)
  }
  let report = ""
  let drift = null
  try {
    report = execFileSync("python3", ["scripts/check-memory-audit.py", "--stats"], { encoding: "utf8" })
  } catch (error) {
    report = String(error.stdout ?? "")
    drift = report.split("\n").filter(line => line.startsWith("DRIFT")).length + " drift"
  }
  check("audit-zero-drift", "MEMORY.md", drift)
  const count = label => Number(new RegExp("^" + label.replace(/[[\]]/g, "\\$&") + ": (\\d+)", "m").exec(report)?.[1] ?? 0)
  const entries = count("registry entries") || 1
  lines.push(`audit-fv-coverage ${Math.round((count("[FV]") * 100) / entries)}`)
  lines.push(`audit-fuzz-coverage ${Math.round((count("[FUZZ]") * 100) / entries)}`)
}

function testing() {
  let targets = 0
  for (const file of walk("test", path => /test\/(fuzz[^/]*|differential)\.mjs$/.test(path))) {
    targets += (readFileSync(file, "utf8").match(/^test\(/gm) ?? []).length
  }
  for (const file of walk("test/zig", path => path.endsWith(".zig"))) {
    targets += (readFileSync(file, "utf8").match(/^test "/gm) ?? []).length
  }
  lines.push(`fuzz-targets ${targets}`)
  const bench = readFileSync("bench/run.mjs", "utf8")
  check("bench-parity-gate", "bench/run.mjs",
    bench.includes("--prove-gate") && /mismatches !== 0/.test(bench) && bench.includes("process.exit(1)")
      ? null : "the parity gate or its --prove-gate check is missing")
}

function documentation() {
  const files = walk(".", path => path.endsWith(".md") && !path.startsWith(".uphill"))
  for (const file of files) {
    const source = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "")
    let problem = null
    for (const match of source.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1].split("#")[0]
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue
      if (!existsSync(join(dirname(file), target))) problem ??= `broken link ${target}`
    }
    check("broken-links", relative(".", file), problem)
  }
}

const categories = { verification, safety, testing, documentation }
const category = categories[process.argv[2]]
if (!category) {
  console.error("usage: quality.mjs " + Object.keys(categories).join("|"))
  process.exit(1)
}
category()
appendFileSync(out, lines.join("\n") + "\n")
