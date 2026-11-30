// Build-time subresource integrity for the web arcade. See docs/integrity.md.
//
//   index.html (HTTPS)  --SRI attributes, import map-->  every script and stylesheet
//   pinned script       --virtual:arcade-pins-------->   wasmi.wasm, raylib/arcade.mjs, raylib/arcade.wasm
//   sw.js (HTTPS)       --embedded pins-------------->   every file of the offline shell
//
// Every pin is the SHA-384 of the bytes that are on disk in `dist/` after Vite has written them.
// Nothing here reads or writes a key: a pin is a public hash.

import { createHash } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { writeOfflineShell } from "./offline-shell.mjs"

const PINS_ID = "virtual:arcade-pins"
const MARK = "data-arcade-pins"

/** The same text a browser reads from an `integrity` attribute. */
export function pinOf(bytes) {
  return "sha384-" + createHash("sha384").update(bytes).digest("base64")
}

/** `{ "/path": pin }` of every file under `dist`, sorted by path. */
export async function pinsOf(dist) {
  const root = resolve(dist)
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const paths = entries.filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(root.length).split(sep).join("/"))
    .sort()
  const pins = {}
  for (const path of paths) pins[path] = pinOf(await readFile(join(root, path)))
  return pins
}

const TAG = /<(script|link)\b([^>]*)>/gi
const ATTRIBUTE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

function attributesOf(text) {
  const attributes = new Map()
  for (const [, name, double, single, bare] of text.matchAll(ATTRIBUTE)) {
    attributes.set(name.toLowerCase(), double ?? single ?? bare ?? "")
  }
  return attributes
}

function escapeAttribute(value) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
}

function tagOf(name, attributes) {
  let text = "<" + name
  for (const [key, value] of attributes) text += value === "" ? " " + key : " " + key + '="' + escapeAttribute(value) + '"'
  return text + ">"
}

/** The pin of a same-origin path. An external or unknown reference cannot be pinned, so it fails the build. */
function pinFor(reference, pins) {
  if (!reference.startsWith("/") || reference.startsWith("//") || /[?#]/.test(reference)) {
    throw new Error("index.html loads " + JSON.stringify(reference) + ", which is not a plain same-origin path and cannot be pinned.")
  }
  const pin = pins[reference]
  if (!pin) throw new Error("index.html loads " + reference + ", which the build did not emit.")
  return pin
}

const isModule = path => /\.m?js$/.test(path) && path !== "/sw.js"

/**
 * Returns `html` with every script, stylesheet and module preload pinned.
 *
 * - `<script src>`, `<link rel="stylesheet">`, `<link rel="modulepreload">` and
 *   `<link rel="preload">` get the `integrity` of the emitted file.
 * - An import map pins every emitted module by URL, which covers dynamic `import()`.
 * - Every emitted chunk under `/assets/` is preloaded with its pin, so its verified source is in
 *   the module map before any script runs, including in browsers without import map integrity.
 *
 * Throws when a tag loads something that has no pin, when the page has an inline script, or
 * when an emitted stylesheet is not linked from the page.
 */
export function sealHtml(html, pins) {
  if (html.includes(MARK)) throw new Error("index.html is already sealed.")
  const pinned = new Set()
  let first = -1
  const sealed = html.replace(TAG, (tag, name, rest, offset) => {
    if (first < 0) first = offset
    const attributes = attributesOf(rest)
    if (name.toLowerCase() === "script") {
      const source = attributes.get("src")
      if (source === undefined) throw new Error("index.html has an inline script. Move it into a bundled module so it is pinned.")
      attributes.set("integrity", pinFor(source, pins))
      pinned.add(source)
      return tagOf("script", attributes)
    }
    const relations = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/)
    if (!relations.some(relation => relation === "stylesheet" || relation === "modulepreload" || relation === "preload")) return tag
    const target = attributes.get("href") ?? ""
    attributes.set("integrity", pinFor(target, pins))
    pinned.add(target)
    return tagOf("link", attributes)
  })
  if (first < 0) throw new Error("index.html loads no script.")

  for (const path of Object.keys(pins)) {
    if (path.endsWith(".css") && !pinned.has(path)) {
      throw new Error(path + " is not linked from index.html, so the browser would load it without a pin.")
    }
  }
  const modules = Object.keys(pins).filter(isModule)
  const map = JSON.stringify({ integrity: Object.fromEntries(modules.map(path => [path, pins[path]])) }).replace(/</g, "\\u003c")
  // The import map must precede every module load, so it goes before the first link or script.
  let head = '<script type="importmap" ' + MARK + ">" + map + "</script>\n"
  for (const path of modules) {
    if (!path.startsWith("/assets/") || pinned.has(path)) continue
    head += "  " + tagOf("link", new Map([["rel", "modulepreload"], ["crossorigin", ""], [MARK, ""], ["href", path], ["integrity", pins[path]]])) + "\n"
  }
  return sealed.slice(0, first) + head + "  " + sealed.slice(first)
}

/**
 * Seals a written `dist/`: pins the page, then writes the offline service worker.
 *
 * `embedded` lists the pins already compiled into the scripts as `{ pin, path }` or
 * `{ pin, under }`. Each must be the pin of an emitted file, at `path` or somewhere below
 * `under`. This is what ties the hashes of the source artifacts to the bytes on disk.
 */
export async function sealDist(dist, embedded = []) {
  const root = resolve(dist)
  let pins = await pinsOf(root)
  if (!pins["/index.html"]) throw new Error("The build wrote no index.html.")
  for (const path of Object.keys(pins)) {
    if (path.endsWith(".html") && path !== "/index.html") throw new Error(path + " is a second page with no pins.")
  }
  for (const { pin, path, under } of embedded) {
    const found = path ? pins[path] === pin : Object.keys(pins).some(file => file.startsWith(under) && pins[file] === pin)
    if (!found) throw new Error("The pin compiled into the scripts for " + (path ?? under + "*") + " matches no emitted file.")
  }
  delete pins["/sw.js"]
  const page = join(root, "index.html")
  await writeFile(page, sealHtml(await readFile(page, "utf8"), pins))
  pins = await pinsOf(root)
  delete pins["/sw.js"]
  await writeOfflineShell(root, pins)
  return pins
}

/**
 * The Vite plugin.
 *
 * `virtual:arcade-pins` exports the pins of the three artifacts that scripts fetch themselves:
 * the interpreter, the renderer script and the renderer module. They are hashed from the
 * committed artifacts, and `sealDist` fails the build unless the emitted files hash the same.
 */
export function arcadeIntegrity({ interpreter = "runtime/wasmi.wasm", renderer = "raylib" } = {}) {
  let config
  const sources = () => ({
    interpreter: resolve(config.root, interpreter),
    rendererScript: resolve(config.publicDir, renderer, "arcade.mjs"),
    rendererWasm: resolve(config.publicDir, renderer, "arcade.wasm")
  })
  const read = async () => {
    const pins = {}
    for (const [name, file] of Object.entries(sources())) pins[name] = pinOf(await readFile(file))
    return pins
  }
  return {
    name: "arcade-integrity",
    configResolved(resolved) {
      config = resolved
      if (resolved.base !== "/") throw new Error("Arcade pins assume the site is served from /.")
    },
    resolveId(id) { if (id === PINS_ID) return "\0" + PINS_ID },
    async load(id) {
      if (id !== "\0" + PINS_ID) return
      for (const file of Object.values(sources())) this.addWatchFile(file)
      return Object.entries(await read()).map(([name, pin]) => "export const " + name + " = " + JSON.stringify(pin)).join("\n")
    },
    async closeBundle() {
      if (config.command !== "build") return
      const pins = await read()
      await sealDist(resolve(config.root, config.build.outDir), [
        { pin: pins.interpreter, under: "/" + config.build.assetsDir + "/" },
        { pin: pins.rendererScript, path: "/" + renderer + "/arcade.mjs" },
        { pin: pins.rendererWasm, path: "/" + renderer + "/arcade.wasm" }
      ])
    }
  }
}
