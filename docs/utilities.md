# Base utilities

`src/utilities/index.ts` exports `utilities`, the list of twenty mini-apps, and `mountUtility(host, id)`, which mounts one and returns its unmount function. Mounting reads nothing and never opens the wallet. Both wait for a press.

A form can be prefilled from the query of its hash route, for example `#/apps/send?asset=usdc&to=0x…&amount=5`. Request USDC produces such a link.

## First-party reads and providers

Reports read Base through `@tevm/effect` and check chain ID 8453. The default Base endpoint can fall back to PublicNode for transient read failures. Operators can configure a different endpoint with `VITE_BASE_RPC`. Protocol links open in a browser tab on the web and in the system browser on Mac. The table lists the information supplied to each provider.

The public SQD Base archive supplies candidate block heights. The app checks the archive’s terminal block hash and fetches matching blocks and receipts from Base. If the archive is unavailable or its response is incomplete, the app reads four consecutive Base blocks directly. [SQD Base dataset](https://docs.sqd.dev/en/data/evm/base-mainnet)

| Utility | Read first-hand from Base | Provider data | Hand-off | Signs |
| --- | --- | --- | --- | --- |
| explorer | Balance, nonce, code, primary Basename, receipt by hash | None | None. Links to `#/explorer/<address>` | No |
| send | Balances, recipient code and nonce, simulation, gas, fees | None | None | ETH transfer, or USDC `transfer` |
| receive | Checksum, primary Basename, ETH and USDC balance | None | None | No |
| request | Payee USDC balance, tracked across presses | None | None | No |
| portfolio | ETH, watched token balances, balances for discovered ERC-20s, Chainlink ETH / USD | Candidate blocks for Transfer events | None | No |
| history | Nonce, direct transactions, ERC-20 transfer receipts | Candidate blocks for the address | None | No |
| swap | Uniswap v3 QuoterV2 quote per fee tier, balance | None | Uniswap: chain, both tokens, amount | No |
| bridge | The token's `bridge()` and `remoteToken()`, balance | None | Superbridge: Base route only | No |
| buy | Balance, tracked across presses; current fees | None | Coinbase: nothing | No |
| lend | Aave `getReserveData`, aToken supply and balance | None | Aave: Base market, reserve | No |
| borrow | Aave `getUserAccountData`, borrow rate | None | Aave: Base market, reserve | No |
| liquidity | Factory `getPool`, pool `slot0`, `liquidity`, token holdings, position count | None | Uniswap: chain, both tokens | No |
| wrap | ETH balance, simulation, gas, fees | None | None | WETH `deposit` |
| unwrap | WETH balance, simulation, gas, fees | None | None | WETH `withdraw` |
| collectibles | ERC-721 ownership and ERC-1155 balances for transfer candidates at the snapshot | Candidate blocks for NFT transfers | None | No |
| tokens | Code, name, symbol, decimals, supply and balance by contract address | Name and symbol search uses the six tokens in the local registry | None | No |
| allowances | ERC-20 `allowance(owner, spender)` | Candidate blocks for Approval events, or a token and spender supplied by the user | None | No |
| revoke | Allowance, simulation, gas, fees | Candidate blocks for Approval events when listing spenders | None | `approve(spender, 0)` |
| gas | Base fee from the block header, priority fee, GasPriceOracle L1 bound, Chainlink ETH / USD | None | None | No |
| basenames | Registry, resolver, registrar expiry and owner, controller availability and price | None | base.org: the name, for a registered name | No |

History, Portfolio, Collectibles and Allowances show the source, block range and snapshot height for each page. Archive pages cover up to 2,048 blocks and examine up to eight matching blocks. **Older blocks** continues below the displayed range and retains the snapshot height for state reads.

A scan checks up to 32 candidate assets or token–spender pairs and reports omitted candidates and unreadable contracts. Older holdings and approvals may be outside the scanned range. History covers direct transactions and ERC-20 transfers and excludes internal ETH movements. Allowance discovery covers ERC-20 Approval events. For an older allowance, enter its token and spender directly. Permit2 and NFT operator approvals are outside the scan.

## Addresses

`src/utilities/registry.ts` holds every address with its source URL and the attestation the app reads from Base before relying on it. A mismatch fails the utility closed.

| Contract | Address | Source | Attested on Base by |
| --- | --- | --- | --- |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | Circle, USDC contract addresses | `symbol()` and `decimals()` |
| WETH | `0x4200000000000000000000000000000000000006` | Base contracts page, OP Stack predeploy | `symbol()` and `decimals()` |
| cbBTC, cbETH, DAI, USDbC | See registry | Coinbase, Base contracts page | `symbol()` and `decimals()` |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | multicall3.com deployments | Read fails without its code |
| GasPriceOracle | `0x420000000000000000000000000000000000000F` | OP Stack predeploys | Fixed predeploy |
| L2StandardBridge | `0x4200000000000000000000000000000000000010` | OP Stack predeploys | A bridged token's `bridge()` |
| Chainlink ETH / USD | `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70` | Chainlink price feed addresses, Base | `description()` and `decimals()`; answers older than two hours are hidden |
| Aave V3 Pool | `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` | bgd-labs/aave-address-book, `AaveV3Base` | `ADDRESSES_PROVIDER()` and the provider's `getPool()` name each other |
| Aave PoolAddressesProvider | `0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D` | Same | Same |
| Uniswap v3 factory | `0x33128a8fC17869897dcE68Ed026d694621f6FDfD` | Uniswap v3 Base deployments | QuoterV2 and the position manager return it from `factory()` |
| Uniswap QuoterV2 | `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` | Same | `factory()` and `WETH9()` |
| Uniswap position manager | `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1` | Same | `factory()` |
| Basenames Registry | `0xb94704422c2a1e396835a571837aa5ae53285a95` | base/basenames README | `owner(namehash("base.eth"))` is the BaseRegistrar |
| Basenames BaseRegistrar | `0x03c4738Ee98aE44591e1A4A4F3CaB6641d95DD9a` | Same | Named by the registry |
| Basenames L2Resolver | `0xC6d566A56A1aFf6508b41f6c90ff131615583BCD` | Same | A primary name must resolve back to the address |
| Basenames UpgradeableRegistrarController proxy | `0xa7d2607c6bd39ae9521e514026cbb078405ab322` | Same | None. Used only for availability and a price that base.org supersedes |

Check a changed or added address against its source before release. The run-time attestation proves that contracts name each other. It does not prove that a source published them.

## What can reach the wallet

`src/utilities/calls.ts` builds five transaction shapes: an ETH transfer, a USDC `transfer`, WETH `deposit`, WETH `withdraw`, and `approve(spender, 0)`. No form field becomes calldata. The sequence for each is:

```
press Review   ->  report reads Base, simulates the call, prices it      (no wallet)
                   session keeps { call, account, ticket, time }
press Confirm  ->  ticket must match the review on screen, under 2 min old
                   classify(call) must be a shape this utility may send
                   sendWalletTransaction(call, account)                  (wallet opens once)
                   wait for the receipt: confirmed, reverted or pending
```

A new review, a failed read, a changed wallet account or a refused confirmation discards the held review. The utilities never request a message signature, a typed-data signature or a raw transaction.

## Tests

Run `ARCADE_UTILITIES_BASE_RPC=https://mainnet.base.org node --import=vibelang/register --test --test-concurrency=1 test/utilities-chain.test.mjs test/utilities-reports.test.mjs` to check the five supported calls and all twenty reports against Base. Contract writes in the tests run on a local Anvil fork. The [payment and lookup browser test](../test/browser/utility-journeys.mjs) exercises a real QR, clipboard sharing, a prefilled payment, fee estimation and token metadata.

Run `ARCADE_EXPLORER_RPC=https://mainnet.base.org node --import=vibelang/register --test test/public-index.test.mjs` for the live Base checks. They exercise historical transfers, NFT ownership, active and revoked allowances, snapshot pagination and archive fallback.
