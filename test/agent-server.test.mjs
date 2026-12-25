import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createInterface } from "node:readline"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const withoutNetwork = { ...process.env }
for (const name of ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL", "ARCADE_PORT"]) delete withoutNetwork[name]

test("the MCP server answers a ping while a script waits, and runs scripts one at a time in order", { timeout: 60000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), "arcade-mcp-"))
  // The first RPC request is held until the test lets it fail, so the first script stays in progress.
  let release
  const requested = Promise.withResolvers()
  const rpc = createServer((req, res) => {
    req.resume()
    const fail = () => { res.writeHead(503); res.end() }
    if (release) return fail()
    release = fail
    requested.resolve()
  }).listen(0, "127.0.0.1")
  await once(rpc, "listening")
  const address = digit => "0x" + digit.repeat(40)
  const child = spawn(process.execPath, ["--import=vibelang/register", "agent/mcp.mjs"], {
    cwd: root, stdio: ["pipe", "pipe", "ignore"],
    env: { ...withoutNetwork, ARCADE_DATA_DIR: data, ARCADE_PUBLIC_NETWORK: JSON.stringify({
      rpc: "http://127.0.0.1:" + rpc.address().port, lobby: address("1"), firstBlock: 0, rules: { lines: address("2"), takeaway: address("3") }
    }) }
  })
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, "exit") }
    rpc.closeAllConnections(); rpc.close()
    await rm(data, { recursive: true, force: true })
  })
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await replies.next()).value)
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  const script = (id, code) => send(id, "tools/call", { name: "run", arguments: { code } })

  // An unknown game is looked up on Base.
  script(1, "return done(await ctx.call('game/rules', " + JSON.stringify({ game: "0x" + "0".repeat(64) }) + "))")
  await requested.promise
  script(2, "return done('second')")
  send(3, "ping")
  const pong = await Promise.race([next(), new Promise(resolve => setTimeout(resolve, 5000, "no reply").unref())])
  assert.deepEqual(pong, { jsonrpc: "2.0", id: 3, result: {} })
  release()
  const first = await next()
  assert.equal(first.id, 1)
  assert.equal(first.result.isError, true)
  // Closing the input still lets every accepted script finish and reply.
  child.stdin.end()
  const second = await next()
  assert.equal(second.id, 2)
  assert.equal(second.result.content[0].text, '"second"')
  assert.equal((await once(child, "exit"))[0], 0)
})

test("the local server says that agent chat needs the hosted arcade", { timeout: 60000 }, async t => {
  // The same sources next to a placeholder client, so the test needs no build and leaves dist/ alone.
  const app = await mkdtemp(join(tmpdir(), "arcade-serve-"))
  t.after(() => rm(app, { recursive: true, force: true }))
  for (const name of await readdir(root)) {
    if (name !== "dist") await symlink(join(root, name), join(app, name))
  }
  await mkdir(join(app, "dist"))
  await writeFile(join(app, "dist", "index.html"), "<!doctype html>")
  const child = spawn(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main", "--import=vibelang/register", "agent/serve.mjs"], {
    cwd: app, stdio: ["ignore", "pipe", "ignore"], env: { ...withoutNetwork, ARCADE_DATA_DIR: join(app, "data"), ARCADE_PORT: "0" }
  })
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, "exit") } })
  const [line] = await once(createInterface({ input: child.stdout }), "line")
  const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0]
  const post = path => fetch(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  const id = "0".repeat(32)
  for (const path of ["/api/conversations", "/api/conversations/" + id + "/turns", "/api/attach/start"]) {
    const reply = await post(path)
    assert.equal(reply.status, 501, path)
    assert.match((await reply.json()).error, /games\.tevm\.sh/)
  }
  assert.equal((await fetch(origin + "/api/conversations/" + id)).status, 501)
  // Everything else is unchanged.
  assert.equal((await fetch(origin + "/")).status, 200)
  assert.equal((await post("/api/catalog")).status, 405)
  assert.equal((await fetch(origin + "/api/unknown")).status, 404)
})
