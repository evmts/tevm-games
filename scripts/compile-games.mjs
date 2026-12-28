import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// Games are Zig, compiled to WebAssembly modules that speak the game ABI in games/abi.zig.
// Solidity is only the lobby, the game anchor and the settlement verifiers.
const root = new URL("../", import.meta.url)

export const gameAbi = 1
export const gameExports = ["game_abi", "game_buffer", "game_initial", "game_step", "game_result"]
export const gameLimits = { memory: 131072, module: 65536, state: 4096, move: 1024, stack: 16384 }

/** Throws unless `bytes` is a game module every host accepts. */
export function checkGame(bytes, label = "game") {
  if (bytes.length > gameLimits.module) throw new Error(label + ": module is larger than 64KiB.")
  const module = new WebAssembly.Module(bytes)
  if (WebAssembly.Module.imports(module).length) throw new Error(label + ": a game module has no imports.")
  const found = WebAssembly.Module.exports(module)
  const functions = found.filter(item => item.kind === "function").map(item => item.name).sort()
  if (functions.join() !== [...gameExports].sort().join()) throw new Error(label + ": exports " + functions.join(", "))
  const memories = found.filter(item => item.kind === "memory")
  if (memories.length !== 1 || found.length !== gameExports.length + 1) throw new Error(label + ": unexpected exports.")
  const instance = new WebAssembly.Instance(module, {})
  const memory = instance.exports[memories[0].name]
  if (memory.buffer.byteLength !== gameLimits.memory) throw new Error(label + ": memory is not two pages.")
  let grew = true
  try { memory.grow(1) } catch { grew = false }
  if (grew) throw new Error(label + ": memory is not fixed.")
  if (instance.exports.game_abi() !== gameAbi) throw new Error(label + ": unknown game ABI.")
  const buffer = instance.exports.game_buffer()
  if (buffer < 0 || buffer + gameLimits.state + gameLimits.move > gameLimits.memory) {
    throw new Error(label + ": workspace is outside memory.")
  }
}

/** Compiles one Zig game source and returns its runtime: the module bytes as hex. */
export function compileGame(source) {
  const path = source instanceof URL ? fileURLToPath(source) : source
  const work = mkdtempSync(join(tmpdir(), "tevm-game-"))
  try {
    const out = join(work, "game.wasm")
    execFileSync(process.env.ZIG || "zig", [
      "build-exe", path,
      "-target", "wasm32-freestanding", "-mcpu=mvp", "-O", "ReleaseSmall", "-fno-entry", "-fstrip",
      ...gameExports.map(name => "--export=" + name),
      "--export-memory", "--initial-memory=" + gameLimits.memory, "--max-memory=" + gameLimits.memory,
      "--stack", String(gameLimits.stack),
      "--cache-dir", join(work, "cache"), "-femit-bin=" + out
    ], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    const bytes = readFileSync(out)
    checkGame(bytes, path)
    return "0x" + bytes.toString("hex")
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function compileContracts() {
  const directory = new URL("contracts/src/", root)
  const sources = {}
  for (const filename of readdirSync(directory).filter(name => name.endsWith(".sol")).sort()) {
    sources[filename] = { content: readFileSync(new URL(filename, directory), "utf8") }
  }
  const output = JSON.parse(execFileSync("solc", ["--standard-json"], {
    encoding: "utf8",
    input: JSON.stringify({
      language: "Solidity",
      sources,
      settings: {
        evmVersion: "cancun",
        optimizer: { enabled: true, runs: 200 },
        outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } }
      }
    })
  }))
  const errors = (output.errors ?? []).filter(issue => issue.severity === "error")
  if (errors.length) throw new Error(errors.map(issue => issue.formattedMessage).join("\n"))
  return name => {
    const compiled = output.contracts?.[name + ".sol"]?.[name]
    if (!compiled) throw new Error("contracts/src/" + name + ".sol does not define " + name + ".")
    return { abi: compiled.abi, creation: "0x" + compiled.evm.bytecode.object }
  }
}

export async function main() {
  const games = {}
  for (const name of ["lines", "takeaway", "volley"]) {
    games[name] = { runtime: compileGame(new URL("games/" + name + ".zig", root)) }
  }
  const contract = compileContracts()
  const lobby = contract("GameLobby")
  const anchor = contract("WasmGame")
  const adapter = contract("GatewaySettlementVerifier")
  await mkdir(new URL("generated/", root), { recursive: true })
  await writeFile(new URL("generated/games.json", root), JSON.stringify(games) + "\n")
  await writeFile(new URL("generated/lobby.json", root), JSON.stringify(lobby.abi))
  await writeFile(new URL("generated/wasm-game.json", root), JSON.stringify(anchor.abi))
  await writeFile(new URL("generated/sp1-adapter.json", root), JSON.stringify(adapter.abi))
  await writeFile(new URL("generated/deployment.json", root),
    JSON.stringify({ GameLobby: lobby.creation, WasmGame: anchor.creation, GatewaySettlementVerifier: adapter.creation }))
}

if (import.meta.main) await main()
