import { createInterface } from "node:readline"
import { homedir } from "node:os"
import { join } from "node:path"
import { MAX_SCRIPT, openHost } from "./host.mjs"

const args = process.argv.slice(2)
if (args.length > 1 || (args.length === 1 && !args[0].startsWith("--game="))) {
  throw new Error("Expected no arguments or --game=<module hash>.")
}
const scope = args[0]?.slice("--game=".length)
const host = await openHost(process.env.ARCADE_DATA_DIR || join(homedir(), ".tevm-games"), scope)
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
const capabilities = [
  "games/guide {} (the module protocol, a Zig example and its build command)",
  "game/deployment {game}", "match/tables {game}", "match/create {game,rules,proof}", "match/join {game,matchId}",
  "match/observe {game,matchId}", "match/prepare {game,matchId,seat,move}",
  "match/witness {game,matchId}", "match/prove {game,matchId}", "match/submit {game,matchId,event}", "match/settlement {game,matchId,proof?}", "games/list {}", "game/rules {game}", "practice/observe {game,table}",
  "practice/play {game,table,turn,seat,move} (move is 0x-prefixed lower-case hex, e.g. \"0x03\")",
  "practice/moves {game,table} (every legal one-byte move)", "practice/reply {game,table,turn} (the computer plays the seat to move)",
  ...(scope ? [] : ["games/create {name,description,path} or {name,description,runtime} (path is an absolute .wasm file, runtime is the module as 0x-prefixed lower-case hex)"])
]
const purpose = scope
  ? "Play one game whose rules are a WebAssembly module. This connection sees only game " + scope + ". "
  : "Create and play two-seat games whose rules are WebAssembly modules, built from Zig. " +
    "To create one, read games/guide, build the module with zig, then call games/create with its path. "
const tool = { name: "run", description: purpose + "Use await ctx.call(name, payload) and return done(value). " + capabilities.join(". "),
  inputSchema: { type: "object", properties: { code: { type: "string", maxLength: MAX_SCRIPT } }, required: ["code"], additionalProperties: false } }
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n")
// Scripts can move a game, so they run one at a time in the order they arrive. Other requests do not wait for them.
let scripts = Promise.resolve()
async function runScript(id, code) {
  let result
  try { result = { content: [{ type: "text", text: JSON.stringify(await host.run(code)) }] } }
  catch (e) { result = { isError: true, content: [{ type: "text", text: e.message || "Game action refused." }] } }
  reply(id, { result })
}
try {
  for await (const line of lines) {
    let msg
    try { msg = JSON.parse(line) } catch { process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n'); continue }
    if (msg === null || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}}\n')
      continue
    }
    if (msg.id === undefined) continue
    let result, error
    switch (msg.method) {
      case "initialize":
        result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tevm-games", version: "0.1.0" } }
        break
      case "ping": result = {}; break
      case "tools/list": result = { tools: [tool] }; break
      case "tools/call":
        if (msg.params?.name !== "run") { error = { code: -32602, message: "Unknown tool" }; break }
        scripts = scripts.then(() => runScript(msg.id, msg.params.arguments?.code))
        continue
      default: error = { code: -32601, message: "Method not found" }
    }
    reply(msg.id, error ? { error } : { result })
  }
} finally { await scripts; await host.close() }
