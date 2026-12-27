import assert from "node:assert/strict"
import test from "node:test"
import { routeConversation } from "../worker/conversation-http.ts"

const origin = "https://arcade.example"
const id = "a".repeat(32)
const token = "s".repeat(43)
const namespace = fetch => ({idFromName: name => name, get: () => ({fetch})})
function post(path, body) {
  return new Request(origin + "/api/" + path + "?private=query", {
    method: "POST",
    headers: {origin, "content-type":"application/json", authorization:"Bearer " + token, "cf-connecting-ip":"192.0.2.1"},
    body: JSON.stringify(body)
  })
}

for (const {name, path, body, route, status, error, rejects} of [
  {name:"rejected fetch", path:"conversations/" + id + "/turns", body:{id:"turn", text:"private message"},
    route:"conversations", status:500, error:"Conversation service unavailable", rejects:true},
  {name:"returned error", path:"attach/start", body:{attachRef:"ar1_" + id + token},
    route:"attach", status:500, error:"Conversation service unavailable"},
  {name:"capacity limit", path:"conversations", body:{},
    route:"conversations", status:503, error:"Conversation capacity reached"}
]) {
  test("conversation edge emits one safe event for " + name, async t => {
    const log = t.mock.method(console, "error", () => {})
    let now = 1000
    t.mock.method(Date, "now", () => now)
    const response = await routeConversation(post(path, body), namespace(async () => {
      now += 17
      if (rejects) throw new Error("private exception")
      return Response.json({error}, {status})
    }))
    assert.equal(response.status, status)
    assert.equal(response.headers.get("access-control-allow-origin"), origin)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), {error})
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [
      [{event:"conversation_request_failed", route, status, durationMs:17}]
    ])
  })
}

test("conversation edge stays quiet on success and client errors", async t => {
  const log = t.mock.method(console, "error", () => {})
  for (const status of [200, 409, 429]) {
    const response = await routeConversation(post("conversations", {}), namespace(async () => Response.json({}, {status})))
    assert.equal(response.status, status)
  }
  const invalid = await routeConversation(post("conversations", {unknown:true}))
  assert.equal(invalid.status, 400)
  assert.equal(log.mock.callCount(), 0)
})
