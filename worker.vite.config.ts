import { resolve } from "node:path"
import { execFileSync } from "node:child_process"
import { copyFile, mkdir } from "node:fs/promises"
import { defineConfig } from "vite"
import { plugins } from "./scripts/bundle-plugins.ts"

let outputDirectory: string

export default defineConfig({
  plugins: [...plugins, {
    name: "cloudflare-wasm-module",
    // worker/rules.ts imports ./wasmi.wasm. It stays external so Cloudflare compiles it as a module at deploy time.
    configResolved(config) { outputDirectory = resolve(config.root, config.build.outDir) },
    async closeBundle() {
      await mkdir(outputDirectory, { recursive: true })
      execFileSync(process.execPath,["scripts/emit-chain-wasm.mjs", outputDirectory])
      await copyFile(new URL("runtime/wasmi.wasm", import.meta.url), resolve(outputDirectory, "wasmi.wasm"))
    }
  }],
  build: {
    outDir: "worker-dist", target: "es2022", copyPublicDir: false,
    lib: { entry: "worker/index.ts", formats: ["es"], fileName: () => "worker.mjs" },
    rolldownOptions: { external: ["cloudflare:workers", "./wasmi.wasm","./arcade-quickjs.wasm"] }
  }
})
