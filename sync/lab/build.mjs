// Writes the lab as one HTML file with no requests: node sync/lab/build.mjs [output.html]
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const read = (path) => readFile(new URL(path, import.meta.url), "utf8")
const [html, css, lab, sync, wasm, games] = await Promise.all(
  ["lab.html", "lab.css", "lab.mjs", "../sync.mjs", "../wasm.mjs", "../../generated/games.json"].map(read))

// These modules import only one another, so in dependency order their bodies form one script.
const body = (source) => source.replace(/^import .*$/gm, "").replace(/^export /gm, "")
const module = Buffer.from(JSON.parse(games).lines.runtime.slice(2), "hex").toString("base64")
const script = [
  `const LINES = Uint8Array.from(atob("${module}"), (char) => char.charCodeAt(0))`,
  ...[sync, wasm].map((source, index) => `const lib${index} = (() => {\n${body(source)}\nreturn { ${
    [...source.matchAll(/^export (?:function|const) (\w+)/gm)].map(([, name]) => name).join(", ")} }\n})()`),
  "const { createAuthority, createReplica } = lib0, { wasmRules } = lib1",
  body(lab)
].join("\n")
if (/<\/script/i.test(script)) throw new Error("A source file would close the inline script.")

const page = html
  .replace("/* lab.css */", () => css)
  .replace("/* lab.mjs */", () => script)
const output = resolve(process.argv[2] ?? "arcade-sync-lab.html")
await writeFile(output, page)
console.log(`${output} (${(Buffer.byteLength(page) / 1024).toFixed(0)} KB)`)
