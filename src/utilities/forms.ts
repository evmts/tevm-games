// The form each utility shows. Reports in reports.vibe read these keys.
import { TOKENS } from "./registry.ts"

export interface Choice {
  readonly value: string
  readonly label: string
}
export interface FieldSpec {
  readonly key: string
  readonly label: string
  /** "text" or "choice". */
  readonly kind: string
  readonly placeholder: string
  readonly hint: string
  readonly initial: string
  readonly options: ReadonlyArray<Choice>
}
export interface FormSpec {
  readonly intro: string
  /** The label of the button that runs the utility. */
  readonly action: string
  /** "none": never asks for a wallet. "optional": works for any address. "required": needs the account. */
  readonly wallet: "none" | "optional" | "required"
  readonly fields: ReadonlyArray<FieldSpec>
}

const text = (key: string, label: string, placeholder: string, hint = "", initial = ""): FieldSpec =>
  ({ key, label, kind: "text", placeholder, hint, initial, options: [] })
const choice = (key: string, label: string, ids: ReadonlyArray<string>, initial: string): FieldSpec => ({
  key, label, kind: "choice", placeholder: "", hint: "", initial,
  options: ids.map(id => ({ value: id, label: id === "eth" ? "ETH" : TOKENS.find(token => token.id === id)?.symbol ?? id }))
})

const ANY_ADDRESS = "0x… or name.base.eth"
const address = (hint = "Leave empty to use your connected wallet.") => text("address", "Address or Basename", ANY_ADDRESS, hint)
const TRADE = ["eth", "usdc", "weth", "cbbtc", "cbeth", "dai"]
const AAVE = ["usdc", "weth", "cbbtc", "cbeth"]

export const forms: Readonly<Record<string, FormSpec>> = {
  explorer: {
    intro: "Read an address, a Basename or a transaction hash from Base, then open it in the explorer.",
    action: "Look up", wallet: "none",
    fields: [text("query", "Address, Basename or transaction hash", ANY_ADDRESS)]
  },
  send: {
    intro: "Send ETH or USDC on Base. You review the exact transaction before your wallet opens.",
    action: "Review", wallet: "required",
    fields: [
      choice("asset", "Asset", ["eth", "usdc"], "usdc"),
      text("to", "Recipient", ANY_ADDRESS, "A mixed-case address is checked against its checksum."),
      text("amount", "Amount", "0.00")
    ]
  },
  receive: {
    intro: "Your address on Base, checked and ready to share.",
    action: "Show my address", wallet: "required", fields: []
  },
  request: {
    intro: "Ask for an exact USDC amount on Base with a link the payer opens in Send.",
    action: "Create request", wallet: "optional",
    fields: [
      text("amount", "USDC amount", "0.00"),
      text("to", "Pay to", ANY_ADDRESS, "Leave empty to be paid at your connected wallet.")
    ]
  },
  portfolio: {
    intro: "ETH and token balances of any address, read from Base.",
    action: "Read balances", wallet: "optional", fields: [address()]
  },
  history: {
    intro: "Recent transactions and token transfers of any address.",
    action: "Read history", wallet: "optional", fields: [address()]
  },
  swap: {
    intro: "Read what Uniswap v3 pools on Base pay for your exact amount, then continue in Uniswap.",
    action: "Get quote", wallet: "optional",
    fields: [choice("from", "Pay with", TRADE, "eth"), choice("to", "Receive", TRADE, "usdc"), text("amount", "Amount to pay", "0.00")]
  },
  bridge: {
    intro: "See how a token moves between Base and Ethereum before you bridge it.",
    action: "Check route", wallet: "optional",
    fields: [choice("token", "Token", ["eth", "usdc", "weth", "cbbtc", "cbeth", "dai", "usdbc"], "eth")]
  },
  buy: {
    intro: "Everything a seller needs to deliver to your address on Base, and a check that it arrived.",
    action: "Check funding", wallet: "optional",
    fields: [choice("asset", "Asset", ["eth", "usdc"], "usdc"), address()]
  },
  lend: {
    intro: "Read Aave V3's current supply rate on Base and what you have supplied.",
    action: "Read rates", wallet: "optional",
    fields: [choice("asset", "Asset", AAVE, "usdc")]
  },
  borrow: {
    intro: "Read an Aave V3 position on Base: collateral, debt, health factor and the borrow rate.",
    action: "Read position", wallet: "optional",
    fields: [choice("asset", "Asset to borrow", AAVE, "usdc"), address()]
  },
  liquidity: {
    intro: "Read the Uniswap v3 pools of a pair on Base: price, holdings and fee tier.",
    action: "Find pools", wallet: "optional",
    fields: [choice("a", "First token", TRADE, "eth"), choice("b", "Second token", TRADE, "usdc")]
  },
  wrap: {
    intro: "Turn ETH into WETH, one for one. You review the exact transaction before your wallet opens.",
    action: "Review", wallet: "required", fields: [text("amount", "ETH to wrap", "0.00")]
  },
  unwrap: {
    intro: "Turn WETH back into ETH, one for one. You review the exact transaction before your wallet opens.",
    action: "Review", wallet: "required", fields: [text("amount", "WETH to unwrap", "0.00")]
  },
  collectibles: {
    intro: "NFTs held by any address, with ownership checked on Base.",
    action: "Read collectibles", wallet: "optional", fields: [address()]
  },
  tokens: {
    intro: "Read what a token contract says about itself, and whether it is the published address.",
    action: "Look up", wallet: "optional",
    fields: [text("query", "Token address, symbol or name", "0x… or USDC", "Leave empty to list the verified tokens.")]
  },
  allowances: {
    intro: "See which apps may spend an address's tokens, and how much.",
    action: "Read allowances", wallet: "optional",
    fields: [
      address(),
      text("token", "Token (optional)", "0x… or USDC", "Enter a token and a spender to check one allowance directly."),
      text("spender", "Spender (optional)", "0x…")
    ]
  },
  revoke: {
    intro: "Remove an app's permission to spend a token. The transaction can only set the allowance to zero.",
    action: "Review", wallet: "required",
    fields: [
      text("token", "Token", "0x… or USDC", "Leave both fields empty to list your allowances."),
      text("spender", "Spender", "0x…")
    ]
  },
  gas: {
    intro: "What a Base transaction costs right now.",
    action: "Read fees", wallet: "optional",
    fields: [text("gas", "Gas amount", "21000", "Enter the gas amount your wallet shows to price that transaction.", "21000")]
  },
  basenames: {
    intro: "Resolve a Basename to its address, or an address to its primary Basename.",
    action: "Resolve", wallet: "none",
    fields: [text("query", "Basename or address", "name.base.eth or 0x…")]
  }
}

/**
 * The starting values of a form. `params` come from a shared link, so each is accepted only
 * for a field the form has, bounded in length, and for a choice only when it is an option.
 */
export function initialValues(id: string, params: URLSearchParams): Record<string, string> {
  const values: Record<string, string> = {}
  for (const field of forms[id]?.fields ?? []) {
    const given = params.get(field.key)
    const usable = given !== null && given.length <= 120 &&
      (field.kind === "choice" ? field.options.some(option => option.value === given) : /^[\x20-\x7e]*$/.test(given))
    values[field.key] = usable ? given.trim() : field.initial
  }
  return values
}
