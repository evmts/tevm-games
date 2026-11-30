import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * Writes `dist/sw.js`, the service worker of the offline shell.
 *
 * `pins` is `{ "/path": "sha384-…" }` of every emitted file except the worker itself, from
 * `pinsOf` in scripts/integrity.mjs. The worker carries the pins in its own source and checks
 * every byte it caches or serves against them (scripts/offline-worker.js).
 */
export async function writeOfflineShell(dist, pins) {
  const shell = {}
  for (const path of Object.keys(pins).sort()) {
    if (path !== "/sw.js") shell[path === "/index.html" ? "/" : path] = pins[path]
  }
  if (!shell["/"]) throw new Error("The offline shell needs index.html.")
  const digest = createHash("sha256")
  for (const [path, pin] of Object.entries(shell)) digest.update(path).update(pin)
  const cacheName = "tevm-arcade-v3-" + digest.digest("hex").slice(0, 16)
  const body = await readFile(new URL("offline-worker.js", import.meta.url), "utf8")
  await writeFile(join(dist, "sw.js"),
    "const cacheName = " + JSON.stringify(cacheName) + ";\nconst pins = " + JSON.stringify(shell) + ";\n" + body)
  return cacheName
}
