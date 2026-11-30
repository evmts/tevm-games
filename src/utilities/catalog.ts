// The twenty Base utilities. `explorer` is the in-app explorer at #/explorer; its entry here
// is the address lookup that opens it.

export interface UtilityInfo {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly description: string
}

export const utilities: ReadonlyArray<UtilityInfo> = [
  { id: "explorer", name: "Explorer", category: "Look up",
    description: "Look up any Base address or Basename: balance, nonce, contract or wallet, then open it in the explorer." },
  { id: "send", name: "Send", category: "Pay",
    description: "Send ETH or USDC on Base to an address or Basename, with a full review before your wallet opens." },
  { id: "receive", name: "Receive", category: "Pay",
    description: "Your checksummed Base address, primary Basename and live ETH and USDC balances, ready to share." },
  { id: "request", name: "Request USDC", category: "Pay",
    description: "Create a payment link for an exact USDC amount on Base and track the balance it pays into." },
  { id: "portfolio", name: "Portfolio", category: "Hold",
    description: "ETH and token balances of any Base address, read from Base and from Blockscout's index." },
  { id: "history", name: "History", category: "Hold",
    description: "Recent transactions and token transfers of any Base address, linked into the explorer." },
  { id: "swap", name: "Swap", category: "Trade",
    description: "A live Uniswap v3 pool quote read from Base, then a hand-off to Uniswap with your tokens and amount." },
  { id: "bridge", name: "Bridge", category: "Move",
    description: "Check whether a token uses Base's native bridge and which Ethereum token it maps to, then bridge." },
  { id: "buy", name: "Buy", category: "Move",
    description: "Funding details for your address, the ETH you need for gas right now, and arrival tracking." },
  { id: "lend", name: "Lend", category: "Earn",
    description: "Aave V3 supply rates and your supplied balance read from Base, then a hand-off to Aave." },
  { id: "borrow", name: "Borrow", category: "Earn",
    description: "Your Aave V3 collateral, debt, health factor and borrow rates read from Base." },
  { id: "liquidity", name: "Liquidity", category: "Earn",
    description: "Uniswap v3 pools for a token pair: fee tiers, in-range liquidity and price, read from Base." },
  { id: "wrap", name: "Wrap ETH", category: "Trade",
    description: "Wrap ETH into WETH one-to-one through the canonical WETH contract, with a full review." },
  { id: "unwrap", name: "Unwrap WETH", category: "Trade",
    description: "Unwrap WETH back to ETH one-to-one through the canonical WETH contract, with a full review." },
  { id: "collectibles", name: "Collectibles", category: "Hold",
    description: "NFTs held by any Base address from Blockscout's index, with ownership confirmed on Base." },
  { id: "tokens", name: "Token lookup", category: "Look up",
    description: "Read a token's name, symbol, decimals and supply from Base, and check it against the verified list." },
  { id: "allowances", name: "Allowances", category: "Secure",
    description: "Find the spenders an address has approved and read each live allowance from Base." },
  { id: "revoke", name: "Revoke", category: "Secure",
    description: "Set a token allowance to zero with one reviewed transaction that can do nothing else." },
  { id: "gas", name: "Gas", category: "Look up",
    description: "Base fee, priority fee and the L1 data fee read from Base, with the cost of common transactions." },
  { id: "basenames", name: "Basenames", category: "Look up",
    description: "Resolve a Basename or an address in both directions, with owner, expiry, availability and price." }
]

export function utilityById(id: string): UtilityInfo | null {
  return utilities.find(utility => utility.id === id) ?? null
}
