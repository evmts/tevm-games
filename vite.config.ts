import { defineConfig } from "vite"
import { plugins } from "./scripts/bundle-plugins.ts"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

function script(name: string) {
  execFileSync(process.execPath, [fileURLToPath(new URL("./scripts/" + name, import.meta.url))], { stdio: "inherit" })
}

// The repository ships compiled game modules, interpreter and renderer.
// Vite only bundles what those steps left on disk, so it needs no Zig or Rust toolchain itself.
export default defineConfig({
  plugins: [...plugins, {
    name: "arcade-assets",
    closeBundle() { script("offline-shell.mjs") },
    apply: "build"
  }],
  resolve: { dedupe: ["effect", "vibelang-runtime"] },
  build: { target: "es2022", assetsInlineLimit: 0 }
})
