import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { AbiCodec, HttpTransport } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import * as chain from "../src/utilities/chain.vibe"
import { classify, sendEthCall, sendUsdcCall, revokeCall, wrapCall, unwrapCall } from "../src/utilities/calls.ts"
import { USDC, WETH } from "../src/utilities/registry.ts"
import { ZERO_ADDRESS, parseUnits, plain, trimUnits } from "../src/utilities/units.ts"

const recipient = "0x0000000000000000000000000000000000000001"
const encode = async (name, types, args) => {
  const abi = [{ type: "function", name, inputs: types.map(type => ({ type })), outputs: [] }]
  return Effect.runPromise(Effect.flatMap(AbiCodec, codec => codec.encodeFunctionData(abi, name, args)).pipe(Effect.provide(VoltaireAbiCodecLive)))
}

test("reviewed calls match Voltaire ABI encoding and only allow validated destinations and amounts", async () => {
  const max = (1n << 256n) - 1n
  const transfer = sendUsdcCall(recipient, max)
  assert.equal(transfer.to, USDC.address)
  assert.equal(transfer.data, await encode("transfer", ["address", "uint256"], [recipient, max]))
  assert.equal(wrapCall(5n).data, await encode("deposit", [], []))
  assert.equal(unwrapCall(5n).data, await encode("withdraw", ["uint256"], [5n]))
  assert.equal(revokeCall(WETH.address, recipient).data, await encode("approve", ["address", "uint256"], [recipient, 0n]))
  for (const [call, kind] of [[transfer, "send-usdc"], [wrapCall(max), "wrap"], [unwrapCall(5n), "unwrap"], [revokeCall(WETH.address, recipient), "revoke"], [sendEthCall(recipient, max), "send-eth"]]) assert.equal(classify(call), kind)
  for (const call of [sendEthCall(ZERO_ADDRESS, 1n), sendUsdcCall(ZERO_ADDRESS, 1n), revokeCall(WETH.address, ZERO_ADDRESS), revokeCall(ZERO_ADDRESS, recipient), { ...transfer, data: transfer.data.slice(0, -1) + "x" }, { ...transfer, to: WETH.address }, { ...transfer, value: "0x1" }, { ...unwrapCall(2n), data: unwrapCall(2n).data.slice(0,-1) + "g" }, wrapCall(-1n), unwrapCall(0n), wrapCall(max + 1n)]) assert.equal(classify(call), null)
  assert.throws(() => sendUsdcCall("0x123", 1n), /20-byte address/)
  assert.throws(() => revokeCall(WETH.address, "xx" + "1".repeat(40)), /20-byte address/)
  assert.throws(() => unwrapCall(max + 1n), /uint256/)
  assert.equal(trimUnits(101n, 2, 0), "1…")
  assert.equal(trimUnits(1n, 2, 0), "<1")
  assert.equal(trimUnits(-1n, 2, 0), ">-1")
  assert.equal(parseUnits(max.toString(), 0), max)
  assert.equal(parseUnits((max + 1n).toString(), 0), null)
  assert.equal(parseUnits("1.000001", 6), 1000001n)
  for (const precision of [-1, 1.5, Infinity, 999999999]) assert.equal(parseUnits("1", precision), null)
  assert.equal(plain("USD\u202eC\u200f\u2066\ufeff"), "USDC")
})

const endpoint = process.env.ARCADE_UTILITIES_BASE_RPC
const services = Layer.merge(VoltaireAbiCodecLive, HttpTransport(endpoint || "https://mainnet.base.org").pipe(Layer.provide(FetchHttpClient.layer)))
const read = operation => Effect.runPromise(operation.pipe(Effect.provide(services)))
test("Base utilities resolve names, quote deployed markets and simulate a funded WETH deposit", { skip: !endpoint }, async t => {
  await read(chain.requireBase())
  const { address } = await read(chain.resolveTarget("jesse.base.eth"))
  assert.match(address, /^0x[0-9a-f]{40}$/)
  const primary = await read(chain.primaryBasename(address))
  assert.ok(primary, "public sample has a forward-confirmed primary name")
  assert.equal(await read(chain.resolveBasename(primary)), address)
  const known = await read(chain.basenameRecord("jesse.base.eth", BigInt(Math.floor(Date.now()/1000))))
  assert.equal(known.address, address)
  const free = await read(chain.basenameRecord("tevm-arcade-fixture-unregistered-9147.base.eth", BigInt(Math.floor(Date.now()/1000))))
  assert.equal(free.available, true)
  assert.ok(free.yearPrice > 0n)
  const account = await read(chain.accountSummary(address))
  assert.ok(account.balance > 0n)
  assert.ok(await read(chain.tokenBalance(USDC.address, address)) >= 0n)
  assert.ok(await read(chain.tokenBalance(WETH.address, address)) >= 0n)
  for (const token of [WETH, USDC]) {
    await read(chain.attestToken(token))
    assert.equal((await read(chain.tokenMeta(token.address))).symbol, token.symbol)
  }
  const reserve = await read(chain.aaveReserve(USDC.address))
  assert.ok(reserve.supplied > 0n && reserve.borrowRate > 0n && reserve.supplyRate > 0n)
  assert.ok((await read(chain.aaveAccount(address))).debt >= 0n)
  const pools = await read(chain.poolStates(WETH.address, USDC.address))
  const quotes = await read(chain.quoteExactInput(WETH.address, USDC.address, 10n ** 16n))
  assert.ok(quotes.length && quotes.every(quote => quote.amountOut > 0n && pools.some(pool => pool.pool === quote.pool)))
  const fees = await read(chain.feeSnapshot())
  assert.ok(fees.baseFee > 0n && fees.block > 0n)
  assert.ok(await read(chain.l1FeeUpperBound(120n)) > 0n)
  assert.ok((await read(chain.ethUsd())).price > 0n)
  const plan = await read(chain.planCall(address, wrapCall(1n)))
  assert.ok(plan.execution > 0n && plan.gas >= 21000n && plan.l1Fee > 0n)
  await assert.rejects(read(chain.planCall(address, sendEthCall(ZERO_ADDRESS, 1n))), /Unrecognized transaction/)
  t.diagnostic(`Base block ${fees.block}, ${quotes.length} WETH/USDC quotes, positive Aave rates, ${plan.gas} estimated wrap gas`)
})
