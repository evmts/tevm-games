import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

const root = new URL("../", import.meta.url)

// Needs no Zig: the built-in Takeaway accepts the same opening move as the game in the guide.
test("the MCP guide states the hex encoding that moves and modules need", async t => {
  const data = await mkdtemp(join(tmpdir(), "arcade-encoding-test-"))
  t.after(() => rm(data, { recursive: true, force: true }))
  const env = { ...process.env, ARCADE_DATA_DIR: data }
  for (const name of ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL", "ARCADE_PORT"]) delete env[name]
  // One MCP process answers a list of requests in order.
  function session(requests) {
    const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n").join("")
    const child = spawnSync(process.execPath, ["--import=vibelang/register", "agent/mcp.mjs"], {
      cwd: root, env, input, encoding: "utf8", timeout: 120000
    })
    assert.equal(child.error, undefined, String(child.error))
    assert.equal(child.status, 0, child.stderr)
    const replies = child.stdout.trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(replies.map(reply => reply.id), requests.map((_, id) => id))
    return replies.map(reply => reply.result)
  }
  const call = (name, input) => ["tools/call", { name: "run", arguments: {
    code: "return done(await ctx.call(" + JSON.stringify(name) + "," + JSON.stringify(input) + "))"
  } }]
  const value = reply => {
    assert.ok(!reply.isError, reply.content[0].text)
    return JSON.parse(reply.content[0].text)
  }
  const namesEncoding = reply => {
    assert.equal(reply.isError, true, reply.content[0].text)
    assert.match(reply.content[0].text, /"0x" followed by lower-case hex/)
  }
  const { takeaway } = JSON.parse(await readFile(new URL("generated/games.json", root)))
  const runtime = typeof takeaway === "string" ? takeaway : takeaway.runtime
  const [tools, guide, list] = session([["tools/list", {}], call("games/guide", {}), call("games/list", {})])
  const game = value(list).find(row => row.name === "Takeaway").id

  await t.test("the documented move plays as written", () => {
    const sample = value(guide).match(/"practice\/play", \{[^}]*move: "([^"]*)"\}/)
    assert.ok(sample, "The guide must show a complete practice/play call.")
    const [played, table] = session([
      call("practice/play", { game, table: "local", turn: 0, seat: 0, move: sample[1] }),
      call("practice/observe", { game, table: "local" })
    ])
    assert.equal(value(played), "Recorded.")
    assert.equal(value(table).turn, 1)
  })

  await t.test("a refused move names the encoding and leaves the table alone", () => {
    const moves = ["03", "0x3", "0x0A", "0x"]
    const replies = session([
      ...moves.map(move => call("practice/play", { game, table: "refused", turn: 0, seat: 0, move })),
      call("practice/observe", { game, table: "refused" })
    ])
    assert.equal(value(replies.pop()).turn, 0)
    replies.forEach(namesEncoding)
  })

  await t.test("a refused module names the encoding", () => {
    // The built-in's own listing, so the prefixed module is accepted as the same game.
    const listing = { name: "Takeaway", description: "" }
    const [bare, prefixed] = session([
      call("games/create", { ...listing, runtime: runtime.slice(2) }), call("games/create", { ...listing, runtime })
    ])
    namesEncoding(bare)
    assert.equal(value(prefixed), game)
  })

  await t.test("the tool description states the prefix for both", () => {
    const { description } = tools.tools[0]
    assert.match(description, /move is 0x-prefixed/)
    assert.match(description, /module as 0x-prefixed/)
  })
})
