import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { defineConfig } from "vite"
import { plugins } from "./scripts/bundle-plugins.ts"
import { arcadeIntegrity } from "./scripts/integrity.mjs"

// The repository ships compiled game modules, interpreter and renderer.
// Vite only bundles what those steps left on disk, so it needs no Zig or Rust toolchain itself.
// After Vite writes dist/, arcadeIntegrity pins every emitted file: SRI in index.html, the pins
// the scripts use for WASM, and the verifying service worker (docs/integrity.md).
export default defineConfig({
  define: { __ARCADE_COMPANION_SHA256__: JSON.stringify(createHash("sha256").update(readFileSync(new URL("./agent/companion.mjs",import.meta.url))).digest("hex")) },
  plugins: [...plugins, arcadeIntegrity()],
  worker: { format: "es", plugins: () => [...plugins] },
  resolve: { dedupe: ["effect", "vibelang-runtime"] },
  build: { cssCodeSplit: false, target: "es2022", assetsInlineLimit: 0 }
})
