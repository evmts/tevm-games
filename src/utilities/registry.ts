// Every address, public provider and hand-off URL the Base utilities use, with its primary source.
//
// Addresses are data, not trust. Before a utility relies on one, chain.vibe reads an attestation
// from Base itself (`attest` below): a token must report the expected symbol and decimals, a
// protocol contract must name its expected sibling. A mismatch fails the utility closed.
// docs/utilities.md maps each utility to the first-party reads and providers listed here.

export const BASE_CHAIN_ID = 8453n
export const BASE_CHAIN_HEX = "0x2105"
/** Base's public, rate-limited endpoint (docs.base.org, "Connecting to Base"). */
export const BASE_PUBLIC_RPC = "https://mainnet.base.org"
/** Blockscout's Base instance: indexed history, token lists, NFTs and approval logs. */
export const BASE_BLOCKSCOUT = "https://base.blockscout.com"

export interface KnownToken {
  /** Lower-case symbol used in forms and hand-off links. */
  readonly id: string
  readonly symbol: string
  readonly name: string
  readonly decimals: number
  /** Lower-case address. */
  readonly address: string
  readonly source: string
}

/** Native ETH in forms. It has no contract. */
export const ETH = { id: "eth", symbol: "ETH", name: "Ether", decimals: 18 } as const

export const TOKENS: ReadonlyArray<KnownToken> = [
  {
    id: "usdc", symbol: "USDC", name: "USD Coin", decimals: 6,
    address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    source: "https://developers.circle.com/stablecoins/usdc-contract-addresses"
  },
  {
    id: "weth", symbol: "WETH", name: "Wrapped Ether", decimals: 18,
    address: "0x4200000000000000000000000000000000000006",
    source: "https://docs.base.org/base-chain/network-information/base-contracts"
  },
  {
    id: "cbbtc", symbol: "cbBTC", name: "Coinbase Wrapped BTC", decimals: 8,
    address: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf",
    source: "https://www.coinbase.com/cbbtc"
  },
  {
    id: "cbeth", symbol: "cbETH", name: "Coinbase Wrapped Staked ETH", decimals: 18,
    address: "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22",
    source: "https://docs.base.org/base-chain/network-information/base-contracts"
  },
  {
    id: "dai", symbol: "DAI", name: "Dai Stablecoin", decimals: 18,
    address: "0x50c5725949a6f0c72e6c4a641f24049a917db0cb",
    source: "https://docs.base.org/base-chain/network-information/base-contracts"
  },
  {
    id: "usdbc", symbol: "USDbC", name: "USD Base Coin (bridged)", decimals: 6,
    address: "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
    source: "https://docs.base.org/base-chain/network-information/base-contracts"
  }
]

export const USDC = TOKENS[0]!
export const WETH = TOKENS[1]!

export function tokenById(id: string): KnownToken | null {
  return TOKENS.find(token => token.id === id.toLowerCase()) ?? null
}
export function tokenByAddress(address: string): KnownToken | null {
  return TOKENS.find(token => token.address === address.toLowerCase()) ?? null
}

export interface KnownContract {
  readonly address: string
  readonly what: string
  /** The read chain.vibe performs on Base before relying on this address. */
  readonly attest: string
  readonly source: string
}

const OP_PREDEPLOYS = "https://specs.optimism.io/protocol/predeploys.html"
const AAVE_BOOK = "https://github.com/bgd-labs/aave-address-book/blob/main/src/AaveV3Base.sol"
const UNISWAP_BASE = "https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments"
const BASENAMES = "https://github.com/base/basenames#contract-addresses"

export const CONTRACTS = {
  multicall3: {
    address: "0xca11bde05977b3631167028862be2a173976ca11",
    what: "Multicall3: ETH balance reads",
    attest: "none: an address without this code returns no data and the read fails",
    source: "https://www.multicall3.com/deployments"
  },
  gasPriceOracle: {
    address: "0x420000000000000000000000000000000000000f",
    what: "OP Stack GasPriceOracle predeploy: L1 data fee",
    attest: "none: a fixed OP Stack predeploy address",
    source: OP_PREDEPLOYS
  },
  l2StandardBridge: {
    address: "0x4200000000000000000000000000000000000010",
    what: "OP Stack L2StandardBridge predeploy",
    attest: "a bridged token's bridge() returns this address",
    source: OP_PREDEPLOYS
  },
  ethUsdFeed: {
    address: "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70",
    what: "Chainlink ETH / USD price feed on Base",
    attest: "description() returns \"ETH / USD\" and decimals() returns 8",
    source: "https://docs.chain.link/data-feeds/price-feeds/addresses?network=base"
  },
  aavePool: {
    address: "0xa238dd80c259a72e81d7e4664a9801593f98d1c5",
    what: "Aave V3 Pool on Base",
    attest: "ADDRESSES_PROVIDER() returns aaveAddressesProvider",
    source: AAVE_BOOK
  },
  aaveAddressesProvider: {
    address: "0xe20fcbdbffc4dd138ce8b2e6fbb6cb49777ad64d",
    what: "Aave V3 PoolAddressesProvider on Base",
    attest: "getPool() returns aavePool",
    source: AAVE_BOOK
  },
  uniswapV3Factory: {
    address: "0x33128a8fc17869897dce68ed026d694621f6fdfd",
    what: "Uniswap v3 factory on Base",
    attest: "QuoterV2.factory() and NonfungiblePositionManager.factory() return this address",
    source: UNISWAP_BASE
  },
  uniswapQuoterV2: {
    address: "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a",
    what: "Uniswap v3 QuoterV2 on Base",
    attest: "factory() returns uniswapV3Factory and WETH9() returns WETH",
    source: UNISWAP_BASE
  },
  uniswapPositions: {
    address: "0x03a520b32c04bf3beef7beb72e919cf822ed34f1",
    what: "Uniswap v3 NonfungiblePositionManager on Base",
    attest: "factory() returns uniswapV3Factory",
    source: UNISWAP_BASE
  },
  basenamesRegistry: {
    address: "0xb94704422c2a1e396835a571837aa5ae53285a95",
    what: "Basenames ENS registry on Base",
    attest: "owner(namehash(\"base.eth\")) returns basenamesBaseRegistrar",
    source: BASENAMES
  },
  basenamesBaseRegistrar: {
    address: "0x03c4738ee98ae44591e1a4a4f3cab6641d95dd9a",
    what: "Basenames BaseRegistrar: expiry and ownership of *.base.eth",
    attest: "registry owner of base.eth",
    source: BASENAMES
  },
  basenamesResolver: {
    address: "0xc6d566a56a1aff6508b41f6c90ff131615583bcd",
    what: "Basenames L2Resolver: primary names",
    attest: "a primary name is shown only when it resolves back to the same address",
    source: BASENAMES
  },
  basenamesController: {
    address: "0xa7d2607c6bd39ae9521e514026cbb078405ab322",
    what: "Basenames UpgradeableRegistrarController proxy: availability and price reads",
    attest: "price shown only together with the registrar's own expiry read",
    source: BASENAMES
  }
} as const satisfies Record<string, KnownContract>

export interface Provider {
  readonly name: string
  readonly role: string
  readonly origin: string
  readonly source: string
}

/** Everything that is not a first-party Base read. */
export const PROVIDERS = {
  blockscout: {
    name: "Blockscout", role: "Indexed history, token holdings, NFTs and approval logs",
    origin: BASE_BLOCKSCOUT, source: "https://docs.blockscout.com/devs/apis"
  },
  uniswap: {
    name: "Uniswap", role: "Swap and liquidity interface",
    origin: "https://app.uniswap.org", source: "https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments"
  },
  aave: {
    name: "Aave", role: "Lending and borrowing interface",
    origin: "https://app.aave.com", source: "https://aave.com/docs/resources/addresses"
  },
  superbridge: {
    name: "Superbridge", role: "Interface to Base's native OP Stack bridge",
    origin: "https://superbridge.app", source: "https://docs.base.org/base-chain/network-information/bridges"
  },
  basenames: {
    name: "Base", role: "Basenames registration and management",
    origin: "https://www.base.org", source: "https://docs.base.org/base-account/basenames/basenames-faq"
  },
  coinbase: {
    name: "Coinbase", role: "Fiat purchase and withdrawal to Base",
    origin: "https://www.coinbase.com", source: "https://docs.base.org/base-chain/network-information/ecosystem-contracts"
  }
} as const satisfies Record<string, Provider>

export interface Handoff {
  readonly label: string
  readonly url: string
  /** Who operates the destination. */
  readonly provider: string
  /** What the link carries, so the player can check it on arrival. */
  readonly detail: string
}

const link = (origin: string, path: string, params: ReadonlyArray<readonly [string, string]>) => {
  const url = new URL(path, origin)
  for (const [key, value] of params) url.searchParams.set(key, value)
  return url.href
}

/** The address Uniswap's interface expects: the literal ETH for the native asset. */
const uniswapCurrency = (token: KnownToken | null) => token === null ? "ETH" : token.address

/** `amount` is the exact decimal the player typed, or "". `null` tokens mean native ETH. */
export function swapHandoff(input: KnownToken | null, output: KnownToken | null, amount: string): Handoff {
  const params: Array<readonly [string, string]> = [
    ["chain", "base"], ["inputCurrency", uniswapCurrency(input)], ["outputCurrency", uniswapCurrency(output)]
  ]
  if (amount !== "") params.push(["value", amount], ["field", "input"])
  return {
    label: "Open this swap in Uniswap", provider: PROVIDERS.uniswap.name,
    url: link(PROVIDERS.uniswap.origin, "/swap", params),
    detail: "Carries: Base, both tokens" + (amount === "" ? "." : " and the amount " + amount + ".")
  }
}

export function liquidityHandoff(a: KnownToken | null, b: KnownToken | null): Handoff {
  return {
    label: "Create a position in Uniswap", provider: PROVIDERS.uniswap.name,
    url: link(PROVIDERS.uniswap.origin, "/positions/create/v3", [
      ["chain", "base"], ["currencyA", uniswapCurrency(a)], ["currencyB", uniswapCurrency(b)]
    ]),
    detail: "Carries: Base and both tokens. Choose the fee tier and range there."
  }
}

/** Aave's reserve page for one asset of the Base market. `kind` only changes the label. */
export function aaveHandoff(asset: KnownToken, kind: "supply" | "borrow"): Handoff {
  return {
    label: (kind === "supply" ? "Supply " : "Borrow ") + asset.symbol + " in Aave", provider: PROVIDERS.aave.name,
    url: link(PROVIDERS.aave.origin, "/reserve-overview/", [
      ["underlyingAsset", asset.address], ["marketName", "proto_base_v3"]
    ]),
    detail: "Carries: the Base market and the " + asset.symbol + " reserve. Enter the amount there."
  }
}

export function bridgeHandoff(): Handoff {
  return {
    label: "Open the Base bridge in Superbridge", provider: PROVIDERS.superbridge.name,
    url: link(PROVIDERS.superbridge.origin, "/base", []),
    detail: "Carries: the Base route. Choose the token, direction and amount there."
  }
}

/** A registered name opens its base.org profile. Anything else opens the registration search. */
export function basenameHandoff(name: string, registered: boolean): Handoff {
  const label = name.replace(/\.base\.eth$/, "")
  const profile = registered && /^[a-z0-9-]{1,63}$/.test(label)
  return {
    label: profile ? "Open " + label + ".base.eth on base.org" : "Register a Basename on base.org",
    provider: PROVIDERS.basenames.name,
    url: link(PROVIDERS.basenames.origin, profile ? "/name/" + label : "/names", []),
    detail: profile ? "Carries: the name " + label + "." : "Carries nothing. Search for the name there."
  }
}

export function buyHandoff(): Handoff {
  return {
    label: "Buy on Coinbase, then withdraw to Base", provider: PROVIDERS.coinbase.name,
    url: link(PROVIDERS.coinbase.origin, "/buy", []),
    detail: "Carries nothing. Copy your address above and choose the Base network when you withdraw."
  }
}

/** Every origin a hand-off may open. Tests hold each builder to this list. */
export const HANDOFF_ORIGINS: ReadonlyArray<string> = [
  PROVIDERS.uniswap.origin, PROVIDERS.aave.origin, PROVIDERS.superbridge.origin,
  PROVIDERS.basenames.origin, PROVIDERS.coinbase.origin
]
