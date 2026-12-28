import assert from "node:assert/strict"
import test from "node:test"
import { once } from "node:events"
import { createServer } from "node:http"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verifyTreasuryRecipient } from "../agent/treasury.mjs"
import { command } from "../scripts/deploy-base.mjs"

// GameLobby fixes its payout recipient at deployment. The only check that this address still
// belongs to the company is verifyTreasuryRecipient, which reads tevm.eth from Ethereum.
// test/deploy-base.test.mjs replaces that check with a stub. These tests run the real one
// against a local Ethereum RPC whose replies are encoded by hand, without the app's codec.
// They cover the registration half of the check and its place in the deployment command.

const registry = "0xf60aba43e1f7f3dab1186ff03b561401c9df85e2"
const resolver = "0xeeeeeeee14d718c2b47d9923deab1335e144eeee"
const owner = "0x" + "a1".repeat(20), payout = "0x" + "b2".repeat(20)

// ENSIP-1 namehash of tevm.eth, its DNS wire form, and the ENSIP-11 coin type of chain 8453.
const node = "67b0a3bdd06e1333464c164bb83951e1d3c4afd449dbe03844b5228e7adf4e4d"
const dnsName = "047465766d0365746800"
const baseCoin = 0x80000000n + 8453n
const registered = 2
const now = 1_800_000_000, safeBlock = "0x64", token = 77n

const word = value => BigInt(value).toString(16).padStart(64, "0")
const bytes = hex => word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64, "0")
const at = (data, index) => BigInt("0x" + data.slice(index * 64, index * 64 + 64))
const dynamic = (data, index) => {
  const start = Number(at(data, index)) * 2
  return data.slice(start + 64, start + 64 + Number(BigInt("0x" + data.slice(start, start + 64))) * 2)
}

/** One eth_call against the ENS contracts. `undefined` is a revert. */
function answer(state, to, input) {
  const selector = input.slice(2, 10), data = input.slice(10)
  if (to === registry) {
    const label = Buffer.from("tevm").toString("hex")
    if (selector === "6f537c72" && dynamic(data, 0) === label) return word(state.expires) // findExpiry(string)
    if (selector === "91b3c037" && dynamic(data, 0) === label) return word(token) // findTokenId(string)
    if (selector === "5c622a0e" && at(data, 0) === token) return word(state.status) // getStatus(uint256)
    if (selector === "6352211e" && at(data, 0) === token) return word(owner) // ownerOf(uint256)
  }
  if (to === resolver && selector === "9061b923" && dynamic(data, 0) === dnsName) { // resolve(bytes,bytes)
    const query = dynamic(data, 1)
    if (query.slice(0, 8) !== "f1cb7e06" || query.slice(8, 72) !== node) return undefined // addr(bytes32,uint256)
    if (at(query.slice(8), 1) !== baseCoin) return undefined
    return word(64) + word(resolver) + bytes(word(32) + bytes(payout.slice(2)))
  }
  return undefined
}

const healthy = { expires: now + 1, status: registered }
const lapsed = { ...healthy, expires: now }

/** `safe` is the state at Ethereum's safe block. Reads at any other block see `unsafe`. */
async function ethereum(t, { safe = healthy, unsafe = healthy, chainId = 1, hasSafe = true } = {}) {
  const methods = [], resolved = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const part of req) body += part
    const { id, method, params } = JSON.parse(body)
    methods.push(method)
    let result
    if (method === "eth_chainId") result = "0x" + chainId.toString(16)
    if (method === "eth_getBlockByNumber") {
      const pinned = params[0] === "safe" || params[0] === safeBlock
      result = pinned && !hasSafe ? null
        : { number: pinned ? safeBlock : "0x70", hash: "0x" + "11".repeat(32), timestamp: "0x" + now.toString(16) }
    }
    if (method === "eth_call") {
      const [call, block] = params
      const pinned = block === safeBlock || block === "safe", to = call.to.toLowerCase()
      const output = answer(pinned ? safe : unsafe, to, call.data ?? call.input)
      if (output !== undefined) result = "0x" + output
      if (output !== undefined && to === resolver) resolved.push(pinned ? "safe" : "unsafe")
    }
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify(result === undefined
      ? { jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted" } }
      : { jsonrpc: "2.0", id, result }))
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections() }))
  return { url: "http://127.0.0.1:" + server.address().port, methods, resolved }
}

const verify = async (t, chain) => {
  const { url } = await ethereum(t, chain)
  return verifyTreasuryRecipient(payout, { ARCADE_ENS_OWNER: owner, ETHEREUM_RPC_URL: url })
}
const wrongOwner = /Confirm company ownership/

test("the payout check refuses a tevm.eth registration that is not active, whatever its records say", async t => {
  // The registry still names the company, and the resolver still names the payout address.
  for (const expires of [0, now - 1, now]) {
    await assert.rejects(verify(t, { safe: { ...healthy, expires } }), wrongOwner, `expires ${expires}`)
  }
  // Only status 2 is a registration.
  for (const status of [0, 1]) {
    await assert.rejects(verify(t, { safe: { ...healthy, status } }), wrongOwner, `status ${status}`)
  }
})

test("an active registration is judged at Ethereum's safe block and then asked for its Base address", async t => {
  // A renewal that Ethereum can still drop does not count.
  await assert.rejects(verify(t, { safe: lapsed, unsafe: healthy }), wrongOwner)
  await assert.rejects(verify(t, { hasSafe: false }), /no safe block/)
  // Control for every refusal above: one second before expiry the check passes the registration
  // and reads the payout record. The local resolver answers only a well-formed query for the
  // Base address of tevm.eth. This asserts the query, not the final verdict.
  const { url, resolved } = await ethereum(t, { unsafe: lapsed })
  await verifyTreasuryRecipient(payout, { ARCADE_ENS_OWNER: owner, ETHEREUM_RPC_URL: url }).catch(() => {})
  assert.deepEqual(resolved, ["safe"])
})

test("the payout check trusts no other chain and needs both addresses before it asks", async t => {
  await assert.rejects(verify(t, { chainId: 8453 }), /Ethereum mainnet/)
  const { url, methods } = await ethereum(t)
  for (const [recipient, ARCADE_ENS_OWNER] of [[payout, undefined], [payout, "tevm.eth"], [undefined, owner], ["0x", owner]]) {
    await assert.rejects(verifyTreasuryRecipient(recipient, { ARCADE_ENS_OWNER, ETHEREUM_RPC_URL: url }), /ARCADE_ENS_OWNER/)
  }
  assert.deepEqual(methods, [])
})

test("every deployment command runs the payout check before it reaches Base", async t => {
  const directory = await mkdtemp(join(tmpdir(), "arcade-payout-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  // Base, the private signer and Ethereum are three separate local endpoints.
  const base = await ethereum(t, { chainId: 8453 }), signer = await ethereum(t, { chainId: 8453 })
  const l1 = await ethereum(t, { safe: lapsed })
  const env = { ARCADE_ENS_OWNER: owner, ETHEREUM_RPC_URL: l1.url, ARCADE_DEPLOY_RPC: signer.url }
  const settings = { rpc: base.url, deployer: "0x" + "e5".repeat(20), hub: "0x" + "f6".repeat(20), recipient: payout,
    trustFee: "5", zkFee: "10", joinWindow: "3600", settleWindow: "7200", zk: false }
  const input = join(directory, "settings.json"), saved = join(directory, "saved.json"), output = join(directory, "plan.json")
  await writeFile(input, JSON.stringify(settings))
  await writeFile(saved, JSON.stringify({ version: 1, settings }))
  // No verifier argument: this is the guard the command line uses.
  for (const args of [["plan", input, output], ["apply", saved], ["verify", saved]]) {
    await assert.rejects(command(args, env), wrongOwner, args[0])
  }
  assert.deepEqual([base.methods, signer.methods], [[], []])
  await assert.rejects(access(output), { code: "ENOENT" })
})
