import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { defineConfig } from "vite"
import { plugins } from "./scripts/bundle-plugins.ts"
import { arcadeIntegrity } from "./scripts/integrity.mjs"

const digestOf = (script: string) =>
  JSON.stringify(createHash("sha256").update(readFileSync(new URL(`./agent/${script}.mjs`, import.meta.url))).digest("hex"))

// The repository ships compiled game modules, interpreter and renderer.
// Vite only bundles what those steps left on disk, so it needs no Zig or Rust toolchain itself.
// After Vite writes dist/, arcadeIntegrity pins every emitted file: SRI in index.html, the pins
// the scripts use for WASM, and the verifying service worker (docs/integrity.md).
export default defineConfig({
  // The digests of the two scripts the arcade asks people to download, for the commands it prints.
  define: { __ARCADE_COMPANION_SHA256__: digestOf("companion"), __ARCADE_REPLAY_SHA256__: digestOf("replay") },
  plugins: [...plugins, arcadeIntegrity()],
  worker: { format: "es", plugins: () => [...plugins] },
  resolve: { dedupe: ["effect", "vibelang-runtime"] },
  build: { cssCodeSplit: false, target: "es2022", assetsInlineLimit: 0 }
})
