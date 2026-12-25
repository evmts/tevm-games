import test from "node:test"
import assert from "node:assert/strict"

// The chat client runs in a page. These are the few browser objects it uses, and an arcade that only answers in memory.
const storage = new Map()
const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
define("__ARCADE_COMPANION_SHA256__", "00".repeat(32))
define("location", { protocol: "https:", hash: "#/" })
define("localStorage", {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => { storage.set(key, String(value)) },
  removeItem: key => { storage.delete(key) }
})
define("navigator", { onLine: true })
define("document", Object.assign(new EventTarget(), { hidden: false }))
define("window", new EventTarget())
const id = "a".repeat(32)
storage.set("tevm.arcade.conversation.v1", JSON.stringify({ id, owner: "fixture" }))
const outbox = "tevm.arcade.conversation.v1.pending." + id

let turns = [], posts = [], reads = 0, refuse
define("fetch", async (path, { method, body }) => {
  if (method === "GET") { reads++; return Response.json({ id, agent: null, pairing: null, turns }) }
  assert.equal(path, "/api/conversations/" + id + "/turns")
  const turn = JSON.parse(body)
  posts.push(turn.id)
  const status = refuse(turn)
  if (status) return Response.json({ error: status === 409 ? "Conversation is full" : "Try later" }, { status })
  if (!turns.some(known => known.id === turn.id)) turns.push({ ...turn, status: "pending", reply: null })
  return Response.json({ turn })
})
const { arcadeChat } = await import("../src/commands/conversation.ts")
const shown = () => arcadeChat.snapshot().turns.map(turn => [turn.id, turn.status, turn.answer])
const start = (queued, answer) => {
  turns = [{ id: "old", text: "Earlier", status: "answered", reply: { text: "An earlier answer.", actions: [] } }]
  posts = []; reads = 0; refuse = answer
  storage.set(outbox, JSON.stringify(queued))
}

test("a message the conversation can never accept is shown as failed once and does not hide earlier answers", async () => {
  start([{ id: "extra", text: "One too many", context: {} }], () => 409)
  await arcadeChat.refresh()
  await arcadeChat.refresh()
  assert.equal(reads, 2, "the transcript is read every time")
  assert.deepEqual(posts, ["extra"], "a permanent refusal is not posted again")
  assert.deepEqual(shown(), [["old", "answered", "An earlier answer."], ["extra", "failed: Conversation is full", ""]])
  assert.equal(arcadeChat.snapshot().error, "")
  assert.equal(JSON.parse(storage.get(outbox))[0].text, "One too many", "the player's text is kept")
  // The player can drop it.
  await arcadeChat.cancel("extra")
  assert.deepEqual(shown(), [["old", "answered", "An earlier answer."]])
  assert.deepEqual(JSON.parse(storage.get(outbox)), [])
})

test("a temporary refusal keeps the messages queued in order and is retried", async () => {
  start([{ id: "one", text: "First", context: {} }, { id: "two", text: "Second", context: {} }], () => 503)
  await arcadeChat.refresh()
  assert.deepEqual(posts, ["one"], "later messages wait for the first")
  assert.deepEqual(shown(), [["old", "answered", "An earlier answer."], ["one", "queued", ""], ["two", "queued", ""]])
  assert.equal(arcadeChat.snapshot().error, "Try later")
  refuse = () => 0
  await arcadeChat.refresh()
  assert.deepEqual(posts, ["one", "one", "two"])
  assert.deepEqual(shown(), [["old", "answered", "An earlier answer."], ["one", "pending", ""], ["two", "pending", ""]])
  assert.equal(arcadeChat.snapshot().error, "")
  assert.deepEqual(JSON.parse(storage.get(outbox)), [])
})
