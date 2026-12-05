import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const depsAuditAndBuild = CiJob.make("deps-audit-and-build", {
  steps: [
    {
      name: "inspect-toolchain-pins",
      run: "node -e 'const p = JSON.parse(require(\"node:fs\").readFileSync(\"package.json\", \"utf8\")); const d = Object.assign({}, p.dependencies, p.devDependencies); for (const k of [\"vibelang\", \"vibelang-runtime\", \"voltaire-effect\", \"@tevm/effect\", \"@tevm/voltaire\", \"@smthrs/flow\", \"@smthrs/plan\", \"@smthrs/engine\", \"effect\"]) { if (!d[k]) { console.error(\"missing dep:\", k); process.exit(1); } console.log(k, \"=\", d[k]); }'",
      timeoutSeconds: 60,
    },
    {
      name: "verify-vendored-tarballs",
      run: "ls -la .packages/*.tgz && bun install --frozen-lockfile",
      timeoutSeconds: 300,
    },
    {
      name: "vibelang-and-vite-build",
      run: "./node_modules/.bin/vibelang -p tsconfig.json && bun run build",
      timeoutSeconds: 300,
    },
  ],
})

const forgeInvariants = CiJob.make("forge-invariants", {
  steps: [
    {
      name: "forge-invariant-suite",
      run: "FORGE_BIN=''; if [ -x \"$HOME/.foundry/bin/forge\" ]; then FORGE_BIN=\"$HOME/.foundry/bin/forge\"; elif command -v forge >/dev/null 2>&1 && forge --version 2>&1 | grep -qi foundry; then FORGE_BIN=\"$(command -v forge)\"; fi; if [ -n \"$FORGE_BIN\" ]; then \"$FORGE_BIN\" test --root contracts --match-contract GameLobbyInvariantTest -vv && \"$FORGE_BIN\" test --root contracts; else echo 'SKIP: foundry forge not installed in sandbox container'; fi",
      timeoutSeconds: 300,
    },
  ],
})

const wasmPlayouts = CiJob.make("wasm-playouts", {
  needs: ["deps-audit-and-build"],
  steps: [
    {
      name: "wasm-playout-invariants",
      run: "bun install --frozen-lockfile && node --import=vibelang/register --test runtime/test.mjs prover/test/*.mjs test/integrity.test.mjs && if command -v zig >/dev/null 2>&1; then node --import=vibelang/register --test test/games.test.mjs; else node --import=vibelang/register --test --test-name-pattern='replays|reject|randomized legal playouts' test/games.test.mjs; fi",
      timeoutSeconds: 300,
    },
    {
      name: "full-node-suite-if-toolchains-present",
      run: "if command -v zig >/dev/null 2>&1 && command -v anvil >/dev/null 2>&1; then bun run test; else echo 'SKIP: zig or anvil not installed in sandbox container; core WASM playouts already passed'; fi",
      timeoutSeconds: 480,
    },
  ],
})

export default Flow.make("deps-rebuild", {
  description:
    "Daily dependency rebuild and invariant check for evmts/tevm-games: vibelang/voltaire-effect/@smthrs/* pins, Forge invariants, and WASM playouts.",
  capabilities: ["sandbox:job"],
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String,
  },
  success: Schema.Struct({
    depsAuditAndBuild: CiJob.Result,
    forgeInvariants: CiJob.Result,
    wasmPlayouts: CiJob.Result,
  }),
  body: (target) =>
    Node.all({
      depsAuditAndBuild: depsAuditAndBuild.call(target),
      forgeInvariants: forgeInvariants.call(target),
      wasmPlayouts: wasmPlayouts.call(target),
    }),
})
