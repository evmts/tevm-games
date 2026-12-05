import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const promptCheck = CiJob.make("gardening-prompt", {
  steps: [
    {
      name: "verify-prompt",
      run: "test -s .smithers/prompts/gardening.md && head -n 5 .smithers/prompts/gardening.md",
      timeoutSeconds: 60,
    },
    {
      name: "verify-manifest",
      run: "node -e 'const fs = require(\"node:fs\"); const m = JSON.parse(fs.readFileSync(\".smithers/factory.json\", \"utf8\")); if (m.apiVersion !== 1 || !Array.isArray(m.contributes?.triggers)) process.exit(1); console.log(\"triggers:\", m.contributes.triggers.length)'",
      timeoutSeconds: 60,
    },
  ],
})

const vibelangBuild = CiJob.make("vibelang-build", {
  steps: [
    {
      name: "install-deps",
      run: "bun install --frozen-lockfile",
      timeoutSeconds: 300,
    },
    {
      name: "vibelang-typecheck",
      run: "./node_modules/.bin/vibelang -p tsconfig.json",
      timeoutSeconds: 180,
    },
    {
      name: "vite-build",
      run: "bun run build",
      timeoutSeconds: 300,
    },
  ],
})

const docsAndFlows = CiJob.make("docs-and-flows", {
  steps: [
    {
      name: "verify-existing-flows",
      run: "for f in arcade-command create-game play-game prove-game settle-match submit-move; do test -s \".smithers/flows/$f/flow.ts\" || exit 1; done; echo 'all 6 arcade flows present'",
      timeoutSeconds: 60,
    },
    {
      name: "check-markdown-links",
      run: "node -e 'const fs = require(\"node:fs\"); const path = require(\"node:path\"); const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.name === \"node_modules\" || e.name === \".git\" || e.name === \".jj\" || e.name === \"dist\" ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(\".md\") ? [path.join(d, e.name)] : []); const errs = []; for (const f of walk(\".\")) { const s = fs.readFileSync(f, \"utf8\"); for (const m of s.matchAll(/\\[[^\\]]+\\]\\(([^)]+)\\)/g)) { const t = (m[1] || \"\").trim().split(\"#\")[0]; if (!t || /^(https?:|mailto:)/.test(t)) continue; if (!fs.existsSync(path.resolve(path.dirname(f), t))) errs.push(f + \" -> \" + t); } } if (errs.length) { console.error(errs.join(\"\\n\")); process.exit(1); } console.log(\"markdown links OK\");'",
      timeoutSeconds: 60,
    },
  ],
})

const testsAndContracts = CiJob.make("tests-and-contracts", {
  needs: ["vibelang-build"],
  steps: [
    {
      name: "wasm-runtime-tests",
      run: "bun install --frozen-lockfile && node --import=vibelang/register --test runtime/test.mjs prover/test/*.mjs && if command -v zig >/dev/null 2>&1; then node --import=vibelang/register --test test/games.test.mjs; else node --import=vibelang/register --test --test-name-pattern='replays|reject|randomized legal playouts' test/games.test.mjs; fi",
      timeoutSeconds: 300,
    },
    {
      name: "forge-tests",
      run: "FORGE_BIN=''; if [ -x \"$HOME/.foundry/bin/forge\" ]; then FORGE_BIN=\"$HOME/.foundry/bin/forge\"; elif command -v forge >/dev/null 2>&1 && forge --version 2>&1 | grep -qi foundry; then FORGE_BIN=\"$(command -v forge)\"; fi; if [ -n \"$FORGE_BIN\" ]; then \"$FORGE_BIN\" test --root contracts; else echo 'SKIP: foundry forge not installed in sandbox container'; fi",
      timeoutSeconds: 300,
    },
  ],
})

export default Flow.make("gardening", {
  description:
    "Daily repository gardening for evmts/tevm-games: prompt hygiene, zero-warning VibeLang build, docs links, WASM playouts, and Forge contract checks.",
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
    promptCheck: CiJob.Result,
    vibelangBuild: CiJob.Result,
    docsAndFlows: CiJob.Result,
    testsAndContracts: CiJob.Result,
  }),
  body: (target) =>
    Node.all({
      promptCheck: promptCheck.call(target),
      vibelangBuild: vibelangBuild.call(target),
      docsAndFlows: docsAndFlows.call(target),
      testsAndContracts: testsAndContracts.call(target),
    }),
})
