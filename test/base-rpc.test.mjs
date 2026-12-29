import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Transport } from "@tevm/effect"
import { BASE_BACKUP_RPC, BASE_RPC, publicBaseTransport } from "../src/wallet/base-rpc.vibe"

const down = { status: 503 }
const revert = { error: { code: 3, message: "execution reverted", data: "0x" } }

// Each handler receives (method, nth call to that endpoint) and returns a status, an RPC error or a result.
const run = (handlers, program) => {
  const calls = []
  const fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input).href
    const side = url === new URL(BASE_RPC).href ? "primary" : url === new URL(BASE_BACKUP_RPC).href ? "backup" : null
    assert.ok(side, `unexpected endpoint ${url}`)
    const { id, method } = JSON.parse(await new Request(url, init).text())
    calls.push(`${side} ${method}`)
    const reply = handlers[side](method, calls.filter(call => call.startsWith(side)).length)
    if (reply.status) return new Response("", { status: reply.status })
    return Response.json({ jsonrpc: "2.0", id, ...reply })
  }
  const http = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))
  return Effect.runPromise(Effect.flatMap(Transport, program).pipe(Effect.provide(publicBaseTransport(BASE_RPC).pipe(Layer.provide(http)))))
    .then(value => ({ value, calls }))
}
const healthy = method => ({ result: method === "eth_chainId" ? "0x2105" : "0x2a" })
const read = transport => transport.request("eth_blockNumber")

test("a failed backup check is retried on the next read, then remembered once it passes", async () => {
  const { value, calls } = await run({ primary: () => down, backup: (method, n) => n === 1 ? down : healthy(method) }, transport =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(read(transport))
      return [error.message, yield* read(transport), yield* read(transport)]
    }))
  assert.match(value[0], /^HTTP 503 from https:\/\/mainnet\.base\.org/)
  assert.deepEqual(value.slice(1), ["0x2a", "0x2a"])
  assert.deepEqual(calls, [
    "primary eth_blockNumber", "backup eth_chainId",
    "primary eth_blockNumber", "backup eth_chainId", "backup eth_blockNumber",
    "primary eth_blockNumber", "backup eth_blockNumber"
  ])
})

test("concurrent reads share one backup check", async () => {
  const { value, calls } = await run({ primary: () => down, backup: healthy }, transport =>
    Effect.all([read(transport), read(transport), read(transport)], { concurrency: "unbounded" }))
  assert.deepEqual(value, ["0x2a", "0x2a", "0x2a"])
  assert.equal(calls.filter(call => call === "backup eth_chainId").length, 1)
})

test("a backup on another chain never serves a read and the primary error is kept", async () => {
  const { value, calls } = await run({ primary: () => down, backup: () => ({ result: "0x1" }) }, transport =>
    Effect.all([Effect.flip(read(transport)), Effect.flip(read(transport))]))
  for (const error of value) assert.match(error.message, /^HTTP 503 from https:\/\/mainnet\.base\.org/)
  assert.ok(!calls.includes("backup eth_blockNumber"))
})

test("reverts and sends never reach the backup", async () => {
  const { value, calls } = await run({ primary: method => method === "eth_call" ? revert : down, backup: healthy }, transport =>
    Effect.all([
      Effect.flip(transport.request("eth_call", [{}])),
      Effect.flip(transport.request("eth_sendRawTransaction", ["0x"])),
      Effect.flip(transport.request("eth_sendTransaction", [{}]))
    ]))
  assert.match(value[0].message, /revert/i)
  assert.deepEqual(calls, ["primary eth_call", "primary eth_sendRawTransaction", "primary eth_sendTransaction"])
})

test("a checked backup's revert reaches the caller", async () => {
  const { value } = await run({ primary: () => down, backup: method => method === "eth_call" ? revert : healthy(method) }, transport =>
    Effect.flip(transport.request("eth_call", [{}])))
  assert.match(value.message, /revert/i)
})
