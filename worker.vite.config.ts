import { copyFile, mkdir } from "node:fs/promises"
import { defineConfig } from "vite"
import { plugins } from "./scripts/bundle-plugins.ts"

export default defineConfig({
  plugins: [...plugins, {
    name: "cloudflare-wasm-module",
    // worker/rules.ts imports ./wasmi.wasm. It stays external so Cloudflare compiles it as a module at deploy time.
    async closeBundle() {
      await mkdir(new URL("worker-dist/", import.meta.url), { recursive: true })
      await copyFile(new URL("runtime/wasmi.wasm", import.meta.url), new URL("worker-dist/wasmi.wasm", import.meta.url))
    }
  }],
  build: {
    outDir: "worker-dist", target: "es2022", copyPublicDir: false,
    lib: { entry: "worker/index.ts", formats: ["es"], fileName: () => "worker.mjs" },
    rolldownOptions: { external: ["cloudflare:workers", "./wasmi.wasm"] }
  }
})
