// The wallet previews every transaction in this worker before it asks for a signature.
import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import { plugins } from "../scripts/bundle-plugins.ts"

test("the replay worker is one file, because a blob URL cannot load a second one", { timeout: 60_000 }, async () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const { output } = await build({
    root, configFile: false, logLevel: "error", plugins: [...plugins], resolve: { dedupe: ["effect", "vibelang-runtime"] },
    build: { write: false, target: "es2022", minify: false, rollupOptions: { input: root + "src/wallet/replay-worker.ts" } }
  })
  const chunks = output.filter(file => file.type === "chunk")
  assert.deepEqual(chunks.map(chunk => chunk.fileName).slice(1), [], "split chunks")
  assert.deepEqual(chunks.flatMap(chunk => [...chunk.imports, ...chunk.dynamicImports]), [])
})
