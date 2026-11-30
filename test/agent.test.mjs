import test from "node:test"
import assert from "node:assert/strict"
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"

const root = new URL("../", import.meta.url)

test("the MCP guide builds a playable Zig game with durable, game-scoped moves", async t => {
  const data = await mkdtemp(join(tmpdir(), "arcade-agent-test-"))
  t.after(() => rm(data, { recursive: true, force:true }))
  // No public network, relay or inherited port: every process is local and offline.
  const env = { ...process.env, ARCADE_DATA_DIR: data }
  for (const name of ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL", "ARCADE_PORT"]) delete env[name]
  function run(code, scope) {
    const packet = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "run", arguments: { code } } }
    const child = spawnSync(process.execPath, ["--import=vibelang/register", "agent/mcp.mjs", ...(scope ? ["--game=" + scope] : [])], {
      cwd: root, env, input: JSON.stringify(packet) + "\n", encoding: "utf8", timeout: 120000
    })
    assert.equal(child.error, undefined, String(child.error))
    assert.equal(child.status, 0, child.stderr)
    const replies = child.stdout.trim().split("\n")
    assert.equal(replies.length, 1, child.stdout)
    const reply = JSON.parse(replies[0])
    assert.equal(reply.id, 7)
    return reply.result
  }
  const invoke = (method, input) => "return done(await ctx.call(" + JSON.stringify(method) + "," + JSON.stringify(input) + "))"
  const value = reply => {
    assert.ok(!reply.isError, reply.content[0].text)
    return JSON.parse(reply.content[0].text)
  }
  const instructions = value(run(invoke("games/guide", {})))
  const source = instructions.match(/Example game\.zig[^\n]*:\n\n([\s\S]*?)\n\nBuild it:/)[1]
  const command = instructions.match(/Build it:\n\n([\s\S]*?)\n\nRegister it/)[1].trim()
  await writeFile(join(data,"game.zig"),source)
  const [compiler,...args] = command.replace(/\\\n\s*/g," ").split(/\s+/)
  assert.equal(compiler,"zig")
  const compilation = spawnSync(compiler,args,{cwd:data,env,encoding:"utf8"})
  assert.equal(compilation.status,0,compilation.stderr)
  // Use the same two snippets and packer an agent sees when it asks for a clickable board.
  const boardSource = instructions.match(/Example board\.zig[^\n]*:\n\n([\s\S]*?)\n\nBuild rules/)[1]
  await writeFile(join(data, "board.zig"), boardSource)
  for (const name of ["abi.zig", "view.zig"]) {
    await copyFile(new URL("games/" + name, root), join(data, name))
  }
  const viewArgs = args.map(arg => arg === "game.zig" ? "board.zig" : arg.replace("=game.wasm", "=view.wasm"))
  const buildView = spawnSync(compiler, viewArgs, { cwd: data, env, encoding: "utf8" })
  assert.equal(buildView.status, 0, buildView.stderr)
  const packing = spawnSync(process.execPath, [
    new URL("scripts/attach-view.mjs", root).pathname, "game.wasm", "view.wasm", "seven.wasm"
  ], { cwd: data, env, encoding: "utf8" })
  assert.equal(packing.status, 0, packing.stderr)
  const path = join(data, "seven.wasm")
  const runtime = "0x" + (await readFile(path)).toString("hex")
  const meta = { name: "Seven", description: "Take the last of seven pieces." }
  const register = invoke("games/create", { path, ...meta })
  const creation = run(register)
  const game = value(creation)
  assert.match(game, /^0x[0-9a-f]{64}$/)
  assert.deepEqual(run(invoke("games/create", {runtime,...meta})), creation)
  assert.equal(run(register, game).isError, true)
  assert.deepEqual(value(run(invoke("games/list",{}),game)).map(row=>row.id),[game])
  const otherGame = value(run(invoke("games/list",{}))).find(row=>row.id !== game).id
  assert.equal(run(invoke("game/rules",{game:otherGame}),game).isError,true)
  for (const arg of ["--game=", "--game"]) {
    const child = spawnSync(process.execPath,["--import=vibelang/register","agent/mcp.mjs",arg],{cwd:root,env,input:"",encoding:"utf8"})
    assert.notEqual(child.status,0,"An invalid game argument must never open an app connection.")
    assert.equal(child.stdout,"")
  }
  assert.deepEqual(value(run(invoke("practice/observe", { game, table: "local" }), game)), { state: "0x0700", turn: 0, result: 0 })
  const input = { game, table: "local", turn: 0, seat: 0, move: "0x02" }
  const played = run(invoke("practice/play", input), game)
  assert.ok(!played.isError, played.content[0].text)
  assert.deepEqual(run(invoke("practice/play", input), game), played)
  assert.deepEqual(value(run(invoke("practice/observe", { game, table: "local" }), game)), { state: "0x0501", turn: 1, result: 0 })
  const finish = [ {turn:1,seat:1,move:"0x03"}, {turn:2,seat:0,move:"0x02"} ]
  for (const move of finish) {
    assert.equal(value(run(invoke("practice/play",{...input,...move}),game)),"Recorded.")
  }
  assert.deepEqual(value(run(invoke("practice/observe",{game,table:"local"}),game)),{state:"0x0001",turn:3,result:1})
  const db = new DatabaseSync(join(data, "runs.sqlite"), { readOnly: true })
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM flows_runs WHERE status='completed'").get().n, 4) } finally { db.close() }
})
