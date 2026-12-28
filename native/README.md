# Tevm Arcade for Mac

Tevm Arcade runs on Apple silicon with macOS 26.2 or later. The native wallet stores a player’s key in the macOS Keychain. The Games and Utilities tabs run the bundled arcade in a separate WebKit process. An internet connection is required for balances, send review and broadcast. Bundled practice games can run offline.

Command-K opens the command palette from Wallet, Games, or Utilities. Escape closes it. Native signing and recovery dialogs keep keyboard focus until you confirm or cancel.

## Wallet

Create a player wallet, restore an encrypted Tevm Arcade backup, or import a 32-byte private key in the native Wallet tab. Export a backup and store its password separately before depositing funds. Backups use AES-256-GCM and 600,000 rounds of PBKDF2-HMAC-SHA256. Import and restore require an empty player wallet. Receive shows the address and a Base-specific QR code.

Send supports native ETH and Circle USDC on Base chain 8453. The native form shows the sender, recipient, amount, asset contract, nonce, calldata, gas limit, execution fee cap, and estimated L1 fee. The L1 charge can change before inclusion. A separate native confirmation approves one quoted transaction. Voltaire signs in an isolated JavaScriptCore context using the checked Keychain key. The submitted hash is displayed even if broadcast acknowledgement is lost. [Circle contracts](https://developers.circle.com/stablecoins/usdc-contract-addresses) · [Base fees](https://docs.base.org/specifications/transactions/network-fees)

The Utilities tab can wrap ETH or unwrap WETH at Base’s canonical WETH contract, and revoke a chosen ERC-20 spender by setting its allowance to exactly zero. The native review shows the token, spender, and current allowance for a revocation. Every quote runs its call on a pinned Base block through a short-lived native ZEVM trusted-mode fork, then checks the result against a call on the upstream Base RPC at the same block. ZEVM has no inbound socket or signing interface. The wallet and the helper rely on the fixed Base RPC for upstream state.

The app verifies Apple's code-signing seal and the expected developer team before loading wallet JavaScript. The web view serves the local web bundle on `tevm-game://local/`. Its main frame can detect the frozen `window.tevmArcadeNative.version` marker. A clicked `tevm-arcade://wallet`, `receive`, or `send` link opens native UI. `tevm-arcade://transfer?asset=USDC&recipient=0x…&amount=1` can prefill a native form. The wallet commands can open a native create, import, restore, encrypted backup, balance, or copy-address action. The wrap and unwrap routes accept an amount, and revoke accepts token and spender. Wallet code builds the calldata from these values. Trusted clicks on the registry’s Uniswap, Aave, Superbridge, Base and Coinbase links open the system browser. The WebKit navigation policy matches the official hosts, paths and parameter shapes, and an isolated content world ties the exact URL to a native pointer or keyboard activation. A separate native confirmation authorizes signing. Web code has no wallet address, private-key, backup, or arbitrary transaction-signing bridge.

## Build and verify

Use Xcode, Zig, the project’s locked dependencies and a built first-party ZEVM checkout. `ZEVM_DIR` selects its native static library. `VOLTAIRE_ZIG_DIR` selects the corresponding Voltaire Zig source with its existing CKZG and BLST components. The package currently targets the minimum declared by the available Apple-silicon ZEVM build.

**Packaging is blocked on a version mismatch.** The [workspace manifest](../package.json)
and [lockfile](../bun.lock) pin `@tevm/voltaire` to 0.7.0. The [packager](build.sh)
requires 0.6.1 and exits before signing on a locked install. Keep the check in
place until the native build has been validated against the selected version.
Run the following checks from the repository root.

```sh
bun run build
native/test.sh
caffeinate -di -t 180 native/test-webkit.sh
caffeinate -di -t 180 native/test-commands.sh
caffeinate -di -t 180 node native/test-hosted.mjs
```

Run the release steps only after the versions agree and the checks pass.

```sh
native/build.sh
python3 native/notarize.py
```

`ARCADE_WEB_DIST` selects the built web assets. The packager includes them inside the signed application, excludes downloadable archives, and produces `native/dist/Tevm-Arcade-macOS-arm64.zip`. It signs the wallet, simulation helper, framework and resources with the Tevm Developer ID. The notary script uses an existing `ARCADE_NOTARY_PROFILE` or Apple's secure password prompt, waits for acceptance, staples the app and rebuilds the downloadable ZIP. Use `python3 native/notarize.py --check` for an authentication-only check. A valid Developer ID signature and Apple notarization are separate release checks.

The native integration suite uses a temporary local Anvil chain and verifies recipient balance changes after ETH and USDC transfers, the WETH balance after wrapping and unwrapping, and the final allowance after revocation. It performs key creation, backup, wrong-password and tamper rejection, recovery and keystore checks without touching production player or operator wallets. The WebKit test blocks HTTP(S), compares actual raylib pixels around a move and exercises native AppKit keyboard activation of each allowed utility handoff.

The native chat test drives the WebKit command palette and a separate HTTP MCP client through pairing, explicit six-digit consent, a leased turn, a reply and revocation. Its default disposable Worker runs on loopback. A release check can target the public service explicitly with `native/test-commands.sh --chat https://games.tevm.sh`. Set `ARCADE_TEST_AGENT=codex` or `claude` to test the installed agent from the actual Mac window. It verifies the downloaded connector’s SHA-256, pairs, reads Base block 45,000,000, opens the suggested explorer action and revokes the grant.
