// The only transactions a utility may hand to the wallet. Each is built here from typed
// values and classified again, from its bytes alone, immediately before the wallet opens.
// Anything that is not one of these five shapes is refused: there is no path from a form
// field to arbitrary calldata.
import { ADDRESS, ZERO_ADDRESS, addressWord, quantity, word } from "./units.ts"
import { USDC, WETH } from "./registry.ts"

/** The exact request `sendWalletTransaction` receives. */
export interface ReviewedCall {
  readonly to: string
  /** Canonical hex quantity of wei. */
  readonly value: string
  readonly data: string
}

const TRANSFER = "0xa9059cbb" // transfer(address,uint256)
const APPROVE = "0x095ea7b3" // approve(address,uint256)
const DEPOSIT = "0xd0e30db0" // deposit()
const WITHDRAW = "0x2e1a7d4d" // withdraw(uint256)

export function sendEthCall(to: string, wei: bigint): ReviewedCall {
  return { to: to.toLowerCase(), value: quantity(wei), data: "0x" }
}
export function sendUsdcCall(to: string, units: bigint): ReviewedCall {
  return { to: USDC.address, value: "0x0", data: TRANSFER + addressWord(to) + word(units) }
}
export function wrapCall(wei: bigint): ReviewedCall {
  return { to: WETH.address, value: quantity(wei), data: DEPOSIT }
}
export function unwrapCall(wei: bigint): ReviewedCall {
  return { to: WETH.address, value: "0x0", data: WITHDRAW + word(wei) }
}
/** `approve(spender, 0)`. The amount is not a parameter: this can only remove an allowance. */
export function revokeCall(token: string, spender: string): ReviewedCall {
  return { to: token.toLowerCase(), value: "0x0", data: APPROVE + addressWord(spender) + word(0n) }
}

export type CallKind = "send-eth" | "send-usdc" | "wrap" | "unwrap" | "revoke"

const ZERO_WORD = "0".repeat(64)
const PADDED_ADDRESS = /^0{24}[0-9a-f]{40}$/
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/

/** The permitted shape `call` has, judged from its bytes, or null. */
export function classify(call: ReviewedCall): CallKind | null {
  const to = call.to
  if (typeof call.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(call.data)) return null
  const data = call.data.toLowerCase()
  if (!ADDRESS.test(to) || to !== to.toLowerCase() || to === ZERO_ADDRESS || !QUANTITY.test(call.value)) return null
  const value = BigInt(call.value)
  const args = data.slice(10)
  if (data === "0x") return value > 0n ? "send-eth" : null
  if (data === DEPOSIT) return to === WETH.address && value > 0n ? "wrap" : null
  if (value !== 0n) return null
  if (data.startsWith(WITHDRAW) && args.length === 64) {
    return to === WETH.address && args !== ZERO_WORD ? "unwrap" : null
  }
  if (args.length !== 128 || !PADDED_ADDRESS.test(args.slice(0, 64)) || args.slice(0, 64) === ZERO_WORD) return null
  if (data.startsWith(TRANSFER)) return to === USDC.address && args.slice(64) !== ZERO_WORD ? "send-usdc" : null
  if (data.startsWith(APPROVE)) return args.slice(64) === ZERO_WORD ? "revoke" : null
  return null
}

export function sameCall(a: ReviewedCall, b: ReviewedCall): boolean {
  return a.to === b.to && a.value === b.value && a.data === b.data
}
