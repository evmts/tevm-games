# Daily Repository Gardening — `evmts/tevm-games`

Act as the autonomous maintainer of `evmts/tevm-games`. Work end-to-end on a clean isolated `jj` workspace rooted at `main@origin` (never touching default `@`).

## Canonical Daily Gardening Checklist

1. **Remove Dead Code & Clean Up Loose Ends**
   - Audit `src/`, `agent/`, `channel/`, `network/`, `runtime/`, `prover/`, `renderer/`, `worker/`, `games/`, and `contracts/` for unused exports, stale scratch helpers, unused dependencies, and compiler warnings.
   - Maintain **zero VibeLang compiler warnings** (`./node_modules/.bin/vibelang -p tsconfig.json`) and clean Vite web + Cloudflare Worker builds (`bun run build`).
   - Preserve existing `.smithers/flows/` (`arcade-command`, `create-game`, `play-game`, `prove-game`, `settle-match`, `submit-move`) exercised by `agent/` and tests.

2. **Handle Unblocked Open Issues & PRs**
   - Triage every open PR and issue (`gh pr list`, `gh issue list`).
   - Merge green, safe, non-breaking PRs; close superseded or blocked PRs with clear technical explanations; comment with concrete status on roadmap/human-gated issues without merging speculative changes.

3. **Strictly Verify Docs, README, Examples, Links & Wiki Accuracy**
   - Verify all Markdown files (`README.md`, `AGENTS.md`, `docs/*.md`, `native/README.md`, `contracts/proof-test/sp1/README.md`, `network/README.md`, `prover/README.md`, `runtime/README.md`, `worker/conversations.md`) have zero broken relative or external links and match actual CLI scripts, contracts, and toolchain pins (Zig `0.16.0`, Foundry, Bun, VibeLang).
   - Ensure documented `.smithers/flows/` and `.smithers/workflows/` entries match disk reality.

4. **Add Useful Tests & Formal / Property Verification**
   - Strengthen `contracts/test/GameLobbyInvariant.t.sol` stateful invariants (ETH solvency & conservation, credits partition & hub isolation, escrow & terminal state machine integrity) and `testFuzz_WasmGameRoundTrip`.
   - Expand deterministic randomized WASM game playout invariants in `test/games.test.mjs` (`Lines`, `Takeaway`, turn alternation, guaranteed termination, exact terminal outcome codes) and ensure Anvil/Base deposit tx compatibility (`test/explorer.test.mjs`, `test/wallet.test.mjs`).

5. **Repo-Specific Gardening Tasks (`evmts/tevm-games`)**
   - Monitor upstream toolchain and vendored `.packages/` tarball alignment: `vibelang`, `vibelang-runtime`, `voltaire-effect` (vendored `2.0.0.tgz` vs npm), `@tevm/effect`, `@tevm/voltaire`, `@smthrs/*` RC pins, and `@effect/*`.
   - Verify `generated/games.json` byte-for-byte determinism against `games/*.zig` under Zig `0.16.0` (note: Zig `0.17.1` removes `[_]u8{0} ** N` in favor of `@splat(0)` and changes game module Keccak-256 hashes — do not silently bump Zig without explicit approval).
   - Confirm CI workflow (`.github/workflows/ci.yml`) stays green across Foundry contracts + Node/Zig/Anvil test & Vite build jobs.

6. **Flag Major Issues & Blockers Clearly**
   - At the end of each run, clearly report any blockers requiring human decisions: Zig `0.16.0` → `0.17.1` game-hash migration, upstream `voltaire-effect@2.0.0` npm publication, live Base mainnet contract/RPC drift, or credential/deployment gates.

## Graduated Deterministic Smithers Cloud Workflows

The following recurring checks have already graduated into deterministic Smithers Cloud workflows in `.smithers/workflows/` (scheduled in `.smithers/factory.json`):

- **`gardening`** (`.smithers/workflows/gardening.ts`) — Daily at `45 6 * * *` (`America/Los_Angeles`) + manual trigger. Verifies prompt/manifest hygiene, VibeLang zero-warning build, docs links, WASM playouts, and Foundry contract suite.
- **`deps-rebuild`** (`.smithers/workflows/deps-rebuild.ts`) — Daily at `0 5 * * *` (`America/Los_Angeles`) + manual trigger. Verifies `vibelang`/`voltaire-effect`/`@smthrs/*` install & build, Forge invariants (`GameLobbyInvariantTest` + fuzz), and WASM playouts.
