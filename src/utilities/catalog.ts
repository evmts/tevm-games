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
    description: "Find a block, transaction or address." },
  { id: "send", name: "Send", category: "Pay",
    description: "Pay an address or Basename." },
  { id: "receive", name: "Receive", category: "Pay",
    description: "Share your Base address and payment QR." },
  { id: "request", name: "Request USDC", category: "Pay",
    description: "Create a USDC payment link." },
  { id: "portfolio", name: "Portfolio", category: "Hold",
    description: "Check ETH and token balances." },
  { id: "history", name: "History", category: "Hold",
    description: "Inspect activity and receipts." },
  { id: "swap", name: "Swap", category: "Trade",
    description: "Quote a token trade on Uniswap." },
  { id: "bridge", name: "Bridge", category: "Move",
    description: "Move assets between Ethereum and Base." },
  { id: "buy", name: "Buy", category: "Move",
    description: "Estimate a purchase before checkout." },
  { id: "lend", name: "Lend", category: "Earn",
    description: "Check Aave supply rates." },
  { id: "borrow", name: "Borrow", category: "Earn",
    description: "Inspect borrowing costs and account health." },
  { id: "liquidity", name: "Liquidity", category: "Earn",
    description: "Explore pools and compare fee tiers." },
  { id: "wrap", name: "Wrap ETH", category: "Trade",
    description: "Exchange ETH for WETH, one to one." },
  { id: "unwrap", name: "Unwrap WETH", category: "Trade",
    description: "Turn WETH back into ETH." },
  { id: "collectibles", name: "Collectibles", category: "Hold",
    description: "Check collectible ownership." },
  { id: "tokens", name: "Token lookup", category: "Look up",
    description: "Inspect a token contract and its supply." },
  { id: "allowances", name: "Allowances", category: "Secure",
    description: "Check which spenders have access." },
  { id: "revoke", name: "Revoke", category: "Secure",
    description: "Remove an existing token allowance." },
  { id: "gas", name: "Gas", category: "Look up",
    description: "Check network fees for a transaction." },
  { id: "basenames", name: "Basenames", category: "Look up",
    description: "Resolve a name or check availability." }
]

export function utilityById(id: string): UtilityInfo | null {
  return utilities.find(utility => utility.id === id) ?? null
}
