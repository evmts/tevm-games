import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const companion = fileURLToPath(new URL("../agent/companion.mjs", import.meta.url))
// The connector allows an agent four minutes and renews its lease every 45 seconds. Only those two timers run faster here.
const fast = "data:text/javascript," + encodeURIComponent(`
  const { setTimeout: later, setInterval: every } = globalThis
  globalThis.setTimeout = (run, ms, ...rest) => later(run, ms === 240000 ? 700 : ms, ...rest)
  globalThis.setInterval = (run, ms, ...rest) => every(run, ms === 45000 ? 100 : ms, ...rest)`)

/**
 * One conversation with one question, held by the real connector. `renew` answers each lease renewal.
 * `leftover` is a saved reply that an earlier run of the connector could not send.
 */
async function converse(t, renew, leftover) {
  const directory = await mkdtemp(join(tmpdir(), "arcade-companion-"))
  // The agent logs its start and then never answers.
  const agent = join(directory, "agent.mjs"), log = join(directory, "starts")
  await writeFile(agent, `import { appendFileSync } from "node:fs"
    appendFileSync(${JSON.stringify(log)}, process.pid + "\\n"); setInterval(() => {}, 1000)`)
  await writeFile(log, "")
  const turn = { id: "turn-1", text: "Hello?", context: {}, status: "pending", reply: null }
  const responses = []
  let polls = 0
  const tools = {
    conversation_read: () => ({ turns: [turn] }),
    conversation_renew: renew,
    // The hosted store leases a turn again until something answers it.
    conversation_next: () => { polls++; return turn.status === "pending" ? { turn, lease: "lease-" + polls } : { turn: null } },
    conversation_respond: reply => { responses.push(reply); turn.status = "answered"; return { turn } }
  }
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const { id, params } = JSON.parse(body)
    let result
    try { result = { structuredContent: tools[params.name](params.arguments) } }
    catch (error) { result = { isError: true, content: [{ type: "text", text: error.message }] } }
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }))
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const mcpUrl = "http://127.0.0.1:" + server.address().port + "/mcp"
  await writeFile(join(directory, "chat.json"), JSON.stringify({
    id: "chat", agent: "acp", binary: process.execPath, argv: [agent], agentToken: "fixture", mcpUrl
  }))
  if (leftover) await writeFile(join(directory, "chat.json.reply"), JSON.stringify(leftover))
  const child = spawn(process.execPath, ["--import", fast, companion, "listen", "chat", "--store", directory], { stdio: ["ignore", "ignore", "pipe"] })
  let output = ""
  child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk })
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, "exit") }
    server.closeAllConnections(); server.close()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    responses,
    starts: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).length,
    // The connector pauses 3.5 seconds after a failure, so a second poll means the first turn is fully over.
    async nextPoll() {
      const deadline = Date.now() + 20000
      while (polls < 2) {
        assert.ok(Date.now() < deadline, "The connector never polled again. " + output)
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
  }
}

test("an agent that never answers is started once and the player gets one timeout answer", { timeout: 60000 }, async t => {
  const chat = await converse(t, () => ({ expiresAt: 0 }))
  await chat.nextPoll()
  assert.equal(chat.responses.length, 1, "one answer")
  assert.equal(chat.responses[0].turnId, "turn-1")
  assert.equal(chat.responses[0].lease, "lease-1")
  assert.match(chat.responses[0].text, /did not answer within 4 minutes/)
  assert.equal(await chat.starts(), 1, "one agent start")
})

test("a turn whose lease was cancelled or lost still sends nothing", { timeout: 60000 }, async t => {
  const chat = await converse(t, () => { throw new Error("Turn lease expired") })
  await chat.nextPoll()
  assert.deepEqual(chat.responses, [])
})

test("a reply left from an older turn does not suppress the timeout answer", { timeout: 60000 }, async t => {
  const chat = await converse(t, () => ({ expiresAt: 0 }), { id: "turn-0", text: "An older reply", actions: [] })
  await chat.nextPoll()
  assert.deepEqual(chat.responses.map(({ turnId, text }) => [turnId, text]), [["turn-1", "Your agent did not answer within 4 minutes."]])
})
