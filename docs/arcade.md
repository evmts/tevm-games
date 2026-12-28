# Base Arcade

Base Arcade has 20 utilities and three local-first games. Choose **Continue on web** to browse. Public lookups need a network connection to Base. Practice games work offline after the web app caches them. The Mac app bundles its games.

## Catalog

| Open | What you can do |
| --- | --- |
| Explorer, Token lookup, Basenames, Gas | Inspect blocks and receipts, verify token metadata, resolve a name, or estimate an execution fee and its L1 data cost. |
| Send, Receive, Request USDC | Send ETH or Circle USDC, share a Base address, or request an exact USDC amount by link or QR. The link opens a prefilled Send form. The request tracks changes to the recipient’s balance. Matching a particular payment requires a transaction receipt. |
| Portfolio, History, Collectibles | Check balances, review transactions and transfers, and confirm collectible ownership. Discovery shows its scanned range. Open earlier blocks to extend the search. |
| Allowances, Revoke | Read a current token allowance for a spender, discover recently approved spenders, and review a transaction setting one allowance to zero. |
| Wrap ETH, Unwrap WETH | Convert ETH and Base WETH one-to-one through the canonical WETH contract. Review the simulation and estimated fees before signing. |
| Swap, Liquidity | Compare live Uniswap v3 pool quotes, prices and holdings. Uniswap’s interface handles the swap or liquidity position. |
| Lend, Borrow | Inspect Aave v3 supply and borrow rates, collateral, debt and health factor. Continue in Aave to change a position. |
| Bridge, Buy | Identify native bridge routes or get funding details for a Base address. Transfers and purchases take place with the selected external provider. |
| Volley, Lines, Takeaway | Play a friend from a link, for free, or practice alone, for both seats or against the computer. See [free tables](free-tables.md). Lines and Takeaway can also join a configured paid lobby. The browser and hub replay each signed move in the same wasmi interpreter. See [game creation](../README.md#create-a-game) and [channels](../README.md#play-over-a-channel). |

## Reconnecting to a paid table

This section covers paid seats. A free table saves a signed move and sends it when the connection returns. See [free tables](free-tables.md#dropped-connections).

When you reopen a saved table, the browser can show the last confirmed moves while it reconnects. If the first connection fails, the browser retries after one second and doubles the wait up to 30 seconds. Leaving the table stops retries. A successful replay clears the connection warning even if nobody has moved. Reconnecting never requests a wallet signature.

The browser saves a move when you sign it, before the hub receives it. If the hub does not answer, the move stays on the board and the browser sends the same signature again, including after a reload. In an authored game, submit the same move again. You cannot sign a different move for that turn. If another device played the turn first, the board shows that move and the page tells you that yours was not used. [How moves are decided](sync.md)

## Wallets and verification

In the browser, choose an installed wallet to share its account. A payment request link supplies the asset, recipient and amount. Signing follows a separate review and wallet confirmation. Base RPC provides balances and simulations. Public archive discovery identifies candidate blocks, whose receipts and holdings the app checks against Base.

On Apple silicon, the native Wallet tab keeps the player key in macOS Keychain. The signed app opens its own review window and runs a trusted-mode [ZEVM](https://zevm.sh) fork simulation against a pinned Base block. The bundled web view can open a native payment form. It cannot read the key or sign through the native wallet. The Mac guide covers backup, signing, notarization and download verification. [Mac wallet](../native/README.md) · [Web asset integrity](integrity.md)

The 20 report paths have been exercised against live Base. Local Anvil tests executed WETH deposits, withdrawals and allowance revocations. Chromium tested an exact 12.345678 USDC request, clipboard sharing, prefilled Send, a 48,000-gas estimate and a USDC contract lookup. On macOS, Vision scanned the rendered QR and recovered the exact token, chain, recipient and amount. [Report tests](../test/utilities-reports.test.mjs) · [Browser journeys](../test/browser/utility-journeys.mjs)

A real SP1 proof for a signed Takeaway match passed the deployed Groth16 gateway at Base block 64,431,423. Two-seat settlement and payout were exercised on a local fork. Production paid seats require configured lobby contracts, a funded hub and a verified payout recipient. [Proof and verification command](../contracts/proof-test/sp1/README.md)
