// Builds one self-contained page, out/play.html. Needs bun, which the repo already uses, and `build.mjs` first.
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { games, out } from "../src/load.mjs"

const here = fileURLToPath(new URL(".", import.meta.url))
const bundle = file => execFileSync("bun", ["build", join(here, file), "--minify", "--target=browser"], { encoding: "utf8" })
const text = bytes => Buffer.from(bytes).toString("base64")
const embedded = {
  worker: bundle("worker.mjs"), games: Object.fromEntries(Object.entries(games).map(([name, bytes]) => [name, text(bytes)])),
  runtime: text(readFileSync(new URL("../../../runtime/wasmi.wasm", import.meta.url))), linked: text(readFileSync(join(out, "kernel-linked.wasm")))
}
const script = "globalThis.embedded=" + JSON.stringify(embedded).replaceAll("<", "\\u003c") + ";\n" + bundle("page.mjs").replaceAll("</script", "<\\/script")
writeFileSync(join(out, "play.html"), readFileSync(join(here, "index.html"), "utf8").replace("/*PAGE*/", () => script))
