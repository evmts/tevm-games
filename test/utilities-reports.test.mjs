import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { AbiCodec, HttpTransport, ethCall, getAccounts, getBlockByNumber, getCode, sendTransaction, waitForTransactionReceipt } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { resolveBasename, tokenBalance } from "../src/utilities/chain.vibe"
import { USDC, WETH, TOKENS } from "../src/utilities/registry.ts"
import { publicIndexer } from "../src/utilities/public-index.ts"
import { classify } from "../src/utilities/calls.ts"
import { runUtility } from "../src/utilities/reports.vibe"

const rpc = process.env.ARCADE_UTILITIES_BASE_RPC

test("live utility reports bind the connected account, amount, payable call and market reads", { skip: !rpc }, async t => {
  const layer = Layer.merge(VoltaireAbiCodecLive, HttpTransport(rpc).pipe(Layer.provide(FetchHttpClient.layer)))
  const read = operation => Effect.runPromise(operation.pipe(Effect.provide(layer)))
  const account = await read(resolveBasename("jesse.base.eth"))
  const memory = new Map()
  const ctx = { account, now: Math.floor(Date.now() / 1000), indexer: publicIndexer(read, TOKENS), memory,
    link: (id, params) => `#/app/${id}?${new URLSearchParams(params)}` }
  const report = (id, values = {}) => read(runUtility(id, { ...ctx, values }))
  const row = (report, label) => report.rows.find(row => row.label === label)?.value

  await t.test("receive and request generate distinct EIP-681 links and only track balance changes", async () => {
    const receive = (await report("receive")).report
    assert.equal(row(receive, "Wallet link (EIP-681)").toLowerCase(), `ethereum:${account}@8453`)
    const request = (await report("request", { amount: "0.000001" })).report
    assert.equal(row(request, "Wallet link (EIP-681)").toLowerCase(), `ethereum:${USDC.address}@8453/transfer?address=${account}&uint256=1`)
    assert.ok(row(request, "Payment link").includes("amount=0.000001"))
    // An unrelated transfer would change the balance between checks. Rewind only the page's local snapshot.
    const balance = await read(tokenBalance(USDC.address, account))
    memory.set(`request:${account}:1`, (balance - 1n).toString())
    const refreshed = (await report("request", { amount: "0.000001" })).report
    assert.match(row(refreshed, "Status"), /Balance increased by/)
    assert.doesNotMatch(row(refreshed, "Status"), /paid|confirmed|settled/i)
    assert.ok(refreshed.notes.some(note => /No payment receipt is matched/.test(note)))
  })
  await t.test("five payment shapes are offered only through review", async () => {
    const recipient = "0x0000000000000000000000000000000000000001"
    for (const [id, args, kind] of [["send", { asset: "eth", to: recipient, amount: "0.000000000000000001" }, "send-eth"], ["wrap", { amount: "0.000000000000000001" }, "wrap"]]) {
      const outcome = await report(id, args)
      assert.equal(classify(outcome.call), kind)
      assert.ok(outcome.report.review.rows.some(row => row.value.toLowerCase().includes(account)))
    }
    for (const [id, token, amount, kind] of [["send", USDC, "0.000001", "send-usdc"], ["unwrap", WETH, "0.000000000000000001", "unwrap"]]) {
      const value = await read(tokenBalance(token.address, account))
      let acceptsWithdrawal = true
      if (kind === "unwrap" && value > 0n) {
        // A wallet with WETH can still reject the native ETH transfer. Check its current behavior.
        const abi = [{ type: "function", name: "withdraw", inputs: [{ type: "uint256" }], outputs: [] }]
        const data = await read(AbiCodec.use(codec => codec.encodeFunctionData(abi, "withdraw", [1n])))
        const outcome = await read(Effect.result(ethCall({ from: account, to: WETH.address, data })))
        acceptsWithdrawal = outcome._tag === "Success"
      }
      const action = report(id, { asset: token.id, to: recipient, amount })
      if (value === 0n) await assert.rejects(action, /hold|balance/i)
      else if (!acceptsWithdrawal) await assert.rejects(action, /rejected a simulation/)
      else assert.equal(classify((await action).call), kind)
    }
    const revoke = await report("revoke", { token: "usdc", spender: recipient })
    if (revoke.call === null) assert.equal(revoke.report.title, "Nothing to revoke")
    else assert.equal(classify(revoke.call), "revoke")
    await assert.rejects(report("send", { asset: "eth", to: "0x" + "0".repeat(40), amount: "1" }), /zero address/)
  })
  await t.test("market and portfolio reports receive real balances, quotes, deployment records and rates", async () => {
    const cases = [
      ["gas", { gas: "48000" }, "Your transaction, 48000 gas"], ["portfolio", {}, "USDC · verified"],
      ["history", {}, "Transactions sent"], ["collectibles", {}, "Address"],
      ["explorer", { query: account }, "ETH balance"], ["basenames", { query: "jesse.base.eth" }, "Resolves to"],
      ["tokens", { query: WETH.address }, "Symbol"], ["swap", { from: "weth", to: "usdc", amount: "0.01" }, "Best single-pool quote"],
      ["liquidity", { a: "weth", b: "usdc" }, "0.05% pool"], ["lend", { asset: "usdc" }, "Supply rate"], ["borrow", { asset: "usdc" }, "Collateral"],
      ["bridge", { token: "usdbc" }, "Ethereum token"], ["buy", { asset: "eth" }, "Deposit address"],
      ["allowances", { token: "usdc", spender: "0x0000000000000000000000000000000000000001" }, "Allowance now"]
    ]
    for (const [id, values, label] of cases) {
      const result = await report(id, values)
      assert.equal(result.call, null, id)
      assert.ok(row(result.report, label), id + " has no " + label)
    }
  })
})

// Seed WETH and an allowance at a fresh address on an isolated fork. Base only serves archive reads.
test("unwrap and revoke produce executable reviewed calls against Base WETH", { skip: !rpc }, async t => {
  const client = endpoint => Layer.merge(VoltaireAbiCodecLive, HttpTransport(endpoint).pipe(Layer.provide(FetchHttpClient.layer)))
  const safe = await Effect.runPromise(getBlockByNumber("safe").pipe(Effect.provide(client(rpc))))
  const local = spawn(process.env.ANVIL || "anvil", ["--host", "127.0.0.1", "--port", "0", "--mnemonic-random", "12", "--fork-url", rpc, "--fork-block-number", String(BigInt(safe.number)), "--chain-id", "8453"], { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => local.kill())
  const lines = createInterface({ input: local.stdout })
  const port = await new Promise((resolve, reject) => {
    local.once("error", reject)
    local.once("exit", code => reject(Error("Local Anvil exited " + code)))
    lines.on("line", line => { const match = /Listening on 127\.0\.0\.1:(\d+)/.exec(line); if (match) resolve(match[1]) })
  })
  const localLayer = client("http://127.0.0.1:" + port)
  const run = program => Effect.runPromise(program.pipe(Effect.provide(localLayer)))
  const [account, spender] = await run(getAccounts())
  assert.equal(await run(getCode(account)), "0x", "use an undelegated local EOA for the withdrawal")
  const ctx = { account: account.toLowerCase(), now: Number(BigInt(safe.timestamp)), indexer: publicIndexer(run, TOKENS), memory: new Map(), link: () => "" }
  const call = async (data, value) => {
    const hash = await run(sendTransaction({ from: account, to: WETH.address, data, value, gas: 100000n }))
    const receipt = await run(waitForTransactionReceipt(hash))
    assert.equal(receipt.status, "0x1")
  }
  const wrap = await run(runUtility("wrap", { ...ctx, values: { amount: "0.000000000000001" } })).catch(error => { throw Error("Simulating initial wrap: " + error.message) })
  await call(wrap.call.data, BigInt(wrap.call.value))
  const approval = [{ type: "function", name: "approve", inputs: [{type:"address"},{type:"uint256"}], outputs: [{type:"bool"}] }]
  await call(await run(AbiCodec.use(codec => codec.encodeFunctionData(approval, "approve", [spender, 12n]))), 0n)
  for (const [id, values] of [["unwrap", {amount:"0.000000000000001"}], ["revoke", {token:"weth", spender}]]) {
    const outcome = await run(runUtility(id, { ...ctx, values })).catch(error => { throw Error("Simulating " + id + ": " + error.message) })
    assert.equal(classify(outcome.call), id)
    assert.ok(outcome.report.review)
    await call(outcome.call.data, BigInt(outcome.call.value))
  }
  const after = await run(runUtility("revoke", { ...ctx, values: { token:"weth", spender } }))
  assert.equal(after.report.title, "Nothing to revoke")
  assert.equal(after.call, null)
})
