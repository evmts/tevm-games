import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { loadRuntime, ops } from "../runtime/host.mjs"
import { fetchPinned, IntegrityError, pinOf as webPin } from "../runtime/pinned.mjs"
import { pinOf, pinsOf, sealDist, sealHtml } from "../scripts/integrity.mjs"

// Hashed here on purpose, without the code under test.
const sha384 = bytes => "sha384-" + createHash("sha384").update(bytes).digest("base64")
const tampered = bytes => { const copy = Buffer.from(bytes); copy[copy.length - 1] ^= 1; return copy }

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <link rel="manifest" href="/manifest.webmanifest">
  <script type="module" crossorigin src="/assets/index-a1.js"></script>
  <link rel="modulepreload" crossorigin href="/assets/vendor-b2.js">
  <link rel="stylesheet" crossorigin href="/assets/index-c3.css">
</head>
<body><div id="root"></div></body>
</html>
`
const FILES = {
  "/index.html": PAGE,
  "/manifest.webmanifest": "{}",
  "/assets/index-a1.js": "import './vendor-b2.js'; import('./stage-d4.js')",
  "/assets/vendor-b2.js": "export const vendor = 1",
  "/assets/stage-d4.js": "export const stage = 1",
  "/assets/index-c3.css": "body { margin: 0 }",
  "/assets/wasmi-e5.wasm": "\0asm interpreter",
  "/raylib/arcade.mjs": "export default () => {}",
  "/raylib/arcade.wasm": "\0asm renderer"
}
const embedded = [
  { pin: sha384(FILES["/assets/wasmi-e5.wasm"]), under: "/assets/" },
  { pin: sha384(FILES["/raylib/arcade.mjs"]), path: "/raylib/arcade.mjs" },
  { pin: sha384(FILES["/raylib/arcade.wasm"]), path: "/raylib/arcade.wasm" }
]

async function fixture(t, files = FILES) {
  const dist = await mkdtemp(join(tmpdir(), "arcade-integrity-"))
  t.after(() => rm(dist, { recursive: true, force: true }))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dist, path)), { recursive: true })
    await writeFile(join(dist, path), text)
  }
  return dist
}

/** `{ href or src: integrity }` of every tag in `html` that carries a pin. */
function tagPins(html) {
  const pins = {}
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/g)) {
    const target = /\s(?:src|href)="([^"]*)"/.exec(tag)?.[1]
    const integrity = /\sintegrity="([^"]*)"/.exec(tag)?.[1]
    if (target && integrity) pins[target] = integrity
  }
  return pins
}
const importMap = html => JSON.parse(/<script type="importmap"[^>]*>(.*?)<\/script>/s.exec(html)[1])

test("the build pin and the browser pin of the same bytes are equal", async () => {
  const bytes = Buffer.from("arcade")
  assert.equal(pinOf(bytes), sha384(bytes))
  assert.equal(await webPin(bytes), sha384(bytes))
})

test("a sealed page pins its scripts, styles and every module before the first load", async t => {
  const dist = await fixture(t)
  const html = sealHtml(PAGE, await pinsOf(dist))
  const expected = path => sha384(FILES[path])
  assert.deepEqual(tagPins(html), {
    "/assets/index-a1.js": expected("/assets/index-a1.js"),
    "/assets/vendor-b2.js": expected("/assets/vendor-b2.js"),
    "/assets/index-c3.css": expected("/assets/index-c3.css"),
    // The dynamically imported chunk is preloaded with its pin too.
    "/assets/stage-d4.js": expected("/assets/stage-d4.js")
  })
  assert.match(html, /<link rel="modulepreload" crossorigin data-arcade-pins href="\/assets\/stage-d4\.js" integrity=/)
  assert.deepEqual(importMap(html), { integrity: {
    "/assets/index-a1.js": expected("/assets/index-a1.js"),
    "/assets/stage-d4.js": expected("/assets/stage-d4.js"),
    "/assets/vendor-b2.js": expected("/assets/vendor-b2.js"),
    "/raylib/arcade.mjs": expected("/raylib/arcade.mjs")
  } })
  const firstLoad = html.search(/<link\b|<script\b(?! type="importmap")/)
  assert.ok(html.indexOf('<script type="importmap"') < firstLoad, "the import map precedes every link and script")
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/, "tags that load no code are unchanged")
  assert.match(html, /<script type="module" crossorigin src="\/assets\/index-a1\.js" integrity="sha384-[^"]{64}"><\/script>/)
})

test("a page that loads something unpinned fails the build", async t => {
  const pins = await pinsOf(await fixture(t))
  const withTag = tag => PAGE.replace("</head>", tag + "\n</head>")
  assert.throws(() => sealHtml(withTag('<script src="https://cdn.example/x.js"></script>'), pins), /cannot be pinned/)
  assert.throws(() => sealHtml(withTag('<script src="//cdn.example/x.js"></script>'), pins), /cannot be pinned/)
  assert.throws(() => sealHtml(withTag('<link rel="stylesheet" href="https://cdn.example/x.css">'), pins), /cannot be pinned/)
  assert.throws(() => sealHtml(withTag('<script src="/assets/missing.js"></script>'), pins), /did not emit/)
  assert.throws(() => sealHtml(withTag("<script>alert(1)</script>"), pins), /inline script/)
  assert.throws(() => sealHtml(PAGE, { ...pins, "/assets/late-f6.css": sha384("a { color: red }") }), /not linked from index\.html/)
  assert.throws(() => sealHtml(sealHtml(PAGE, pins), pins), /already sealed/)
})

test("sealing hashes the bytes on disk and writes them into the page and the worker", async t => {
  const dist = await fixture(t)
  await sealDist(dist, embedded)
  const html = await readFile(join(dist, "index.html"), "utf8")
  for (const [path, pin] of Object.entries(tagPins(html))) {
    assert.equal(pin, sha384(await readFile(join(dist, path))), path)
  }
  const worker = await readFile(join(dist, "sw.js"), "utf8")
  const pins = JSON.parse(/^const pins = (.*);$/m.exec(worker)[1])
  assert.deepEqual(Object.keys(pins).sort(), Object.keys(FILES).map(path => path === "/index.html" ? "/" : path).sort())
  assert.equal(pins["/"], sha384(html), "the worker pins the sealed page, not the page Vite wrote")
  for (const [path, pin] of Object.entries(pins)) {
    assert.equal(pin, sha384(await readFile(join(dist, path === "/" ? "index.html" : path))), path)
  }
  assert.match(worker, /^const cacheName = "tevm-arcade-v3-[0-9a-f]{16}";$/m)
})

test("a build whose emitted WASM or renderer differs from the compiled-in pin fails", async t => {
  for (const path of ["/assets/wasmi-e5.wasm", "/raylib/arcade.wasm", "/raylib/arcade.mjs"]) {
    const dist = await fixture(t, { ...FILES, [path]: tampered(FILES[path]) })
    await assert.rejects(sealDist(dist, embedded), /matches no emitted file/, path)
    assert.equal(existsSync(join(dist, "sw.js")), false, "no worker is written for a build that failed its pins")
    assert.equal(await readFile(join(dist, "index.html"), "utf8"), PAGE)
  }
})

test("a second page fails the build", async t => {
  const dist = await fixture(t, { ...FILES, "/other.html": PAGE })
  await assert.rejects(sealDist(dist, embedded), /second page/)
})

// A fetch whose replies are served in order, to model the HTTP cache then the network.
function replies(...bodies) {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push(init.cache)
    const body = bodies[Math.min(calls.length - 1, bodies.length - 1)]
    return body === null ? new Response("gone", { status: 404 }) : new Response(body)
  }
  return { calls, fetcher }
}

test("pinned bytes are returned only when they match", async () => {
  const script = Buffer.from("export default 1")
  const pin = sha384(script)
  const clean = replies(script)
  assert.deepEqual(Buffer.from(await fetchPinned("/raylib/arcade.mjs", pin, clean.fetcher)), script)
  assert.deepEqual(clean.calls, ["default"])

  const changed = replies(Buffer.from("export default 1;steal()"))
  await assert.rejects(fetchPinned("/raylib/arcade.mjs", pin, changed.fetcher), IntegrityError)
  assert.deepEqual(changed.calls, ["default", "reload"], "a mismatch is retried once past the HTTP cache")

  const stale = replies(Buffer.from("an older release"), script)
  assert.deepEqual(Buffer.from(await fetchPinned("/raylib/arcade.mjs", pin, stale.fetcher)), script)

  const none = replies(script)
  for (const missing of [undefined, "", "sha384-", "sha256-" + pin.slice(7), pin + " " + pin]) {
    await assert.rejects(fetchPinned("/raylib/arcade.mjs", missing, none.fetcher), IntegrityError)
  }
  assert.deepEqual(none.calls, [], "nothing is fetched without a pin")
  await assert.rejects(fetchPinned("/raylib/arcade.mjs", pin, replies(null).fetcher), /HTTP 404/)
})

test("the interpreter runs only from bytes that match its pin", async t => {
  const interpreter = await readFile(new URL("../runtime/wasmi.wasm", import.meta.url))
  const integrity = sha384(interpreter)
  let served = interpreter
  t.mock.method(globalThis, "fetch", async () => new Response(served))

  const run = await loadRuntime({ url: "https://arcade.example/assets/wasmi.wasm", integrity })
  assert.equal(run(new Uint8Array(8), ops.initial, new Uint8Array(0), 0, new Uint8Array(0)).reason, "module")

  // A valid WebAssembly module that is not the pinned interpreter must not be compiled in its place.
  served = Buffer.concat([interpreter, Buffer.from([0, 2, 1, 0x78])])
  assert.doesNotThrow(() => new WebAssembly.Module(served))
  await assert.rejects(loadRuntime({ url: "https://arcade.example/assets/wasmi.wasm", integrity }), IntegrityError)
  served = interpreter
  await assert.rejects(loadRuntime("https://arcade.example/assets/wasmi.wasm"), IntegrityError)
  await assert.rejects(loadRuntime({ url: "https://arcade.example/assets/wasmi.wasm" }), IntegrityError)
})

// Runs dist/sw.js against an in-memory Cache Storage and network.
async function offlineShell(t, files = FILES) {
  const dist = await fixture(t, files)
  await sealDist(dist, embedded)
  const source = await readFile(join(dist, "sw.js"), "utf8")
  const pins = JSON.parse(/^const pins = (.*);$/m.exec(source)[1])
  const types = { js: "text/javascript", mjs: "text/javascript", css: "text/css", wasm: "application/wasm", html: "text/html" }
  const network = new Map()
  for (const key of Object.keys(pins)) {
    const path = key === "/" ? "/index.html" : key
    network.set(key, { bytes: await readFile(join(dist, path)), type: types[path.split(".").pop()] ?? "application/octet-stream" })
  }
  const stores = new Map()
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map())
      const store = stores.get(name)
      return {
        match: async key => store.has(key) ? new Response(store.get(key).bytes, { headers: { "content-type": store.get(key).type } }) : undefined,
        put: async (key, response) => { store.set(key, { bytes: Buffer.from(await response.arrayBuffer()), type: response.headers.get("content-type") }) },
        delete: async key => store.delete(key)
      }
    },
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name)
  }
  const state = { online: true, requests: [], skipped: false, claimed: false }
  const fetcher = async (key, init) => {
    state.requests.push(key + " " + init.cache)
    if (!state.online) throw new TypeError("Failed to fetch")
    const file = network.get(key)
    return file ? new Response(file.bytes, { headers: { "content-type": file.type } }) : new Response("Not found.", { status: 404 })
  }
  const listeners = {}
  const self = {
    location: { origin: "https://arcade.example" },
    addEventListener: (type, listener) => { listeners[type] = listener },
    skipWaiting: async () => { state.skipped = true },
    clients: { claim: async () => { state.claimed = true } }
  }
  new Function("self", "caches", "fetch", source)(self, caches, fetcher)
  const lifecycle = async type => {
    let done
    listeners[type]({ waitUntil: promise => { done = promise } })
    await done
  }
  const cacheName = /^const cacheName = (.*);$/m.exec(source)[1].slice(1, -1)
  return {
    pins, network, stores, state, cacheName,
    install: () => lifecycle("install"),
    activate: () => lifecycle("activate"),
    /** The worker's reply, or undefined when it leaves the request to the browser. */
    request(url, method = "GET") {
      let reply
      listeners.fetch({ request: { url: new URL(url, self.location.origin).href, method }, respondWith: promise => { reply = promise } })
      return reply
    }
  }
}

test("the offline shell installs every file after checking it, then serves it offline", async t => {
  const shell = await offlineShell(t)
  await shell.install()
  assert.equal(shell.state.skipped, true)
  assert.deepEqual([...shell.stores.get(shell.cacheName).keys()].sort(), Object.keys(shell.pins).sort())
  assert.ok(shell.state.requests.every(request => request.endsWith(" no-cache")), "installation revalidates every file")

  shell.stores.set("tevm-arcade-v2-0000000000000000", new Map())
  shell.stores.set("another-app", new Map())
  await shell.activate()
  assert.deepEqual([...shell.stores.keys()].sort(), ["another-app", shell.cacheName].sort())
  assert.equal(shell.state.claimed, true)

  shell.state.online = false
  for (const key of Object.keys(shell.pins)) {
    const reply = await shell.request(key)
    assert.equal(reply.status, 200, key)
    assert.equal(sha384(Buffer.from(await reply.arrayBuffer())), shell.pins[key], key)
  }
  const page = await shell.request("/index.html?game=0x01")
  assert.equal(page.headers.get("content-type"), "text/html")
  assert.equal(page.headers.get("x-content-type-options"), "nosniff")
  assert.equal(sha384(Buffer.from(await page.arrayBuffer())), shell.pins["/"])
  const invitation = await shell.request("/play/volley")
  assert.equal(sha384(Buffer.from(await invitation.arrayBuffer())), shell.pins["/"], "an invitation opens the pinned page")
  assert.equal(shell.request("/play/chess"), undefined)
  assert.equal(shell.request("/api/catalog"), undefined, "the worker leaves unpinned paths alone")
  assert.equal(shell.request("/assets/index-a1.js?x=1"), undefined)
  assert.equal(shell.request("/assets/index-a1.js", "POST"), undefined)
  assert.equal(shell.request("https://elsewhere.example/assets/index-a1.js"), undefined)
})

test("a tampered script or module stops installation and leaves no cache", async t => {
  for (const key of ["/assets/stage-d4.js", "/assets/wasmi-e5.wasm", "/raylib/arcade.wasm", "/assets/index-c3.css", "/"]) {
    const shell = await offlineShell(t)
    const file = shell.network.get(key)
    shell.network.set(key, { ...file, bytes: tampered(file.bytes) })
    await assert.rejects(shell.install(), /differ from this release/, key)
    assert.equal(shell.state.skipped, false, "a worker that failed its pins never takes over")
    assert.deepEqual([...shell.stores.keys()], [], key)
  }
  const missing = await offlineShell(t)
  missing.network.delete("/raylib/arcade.mjs")
  await assert.rejects(missing.install(), /HTTP 404/)
  assert.deepEqual([...missing.stores.keys()], [])
})

test("a changed cache entry is never served, and is repaired when the release is reachable", async t => {
  const shell = await offlineShell(t)
  await shell.install()
  const key = "/assets/index-a1.js"
  const store = shell.stores.get(shell.cacheName)
  const poison = () => store.set(key, { bytes: Buffer.from("steal()"), type: "text/javascript" })

  poison()
  shell.state.online = false
  const refused = await shell.request(key)
  assert.equal(refused.status, 503)
  assert.doesNotMatch(await refused.text(), /steal/)
  assert.equal(store.has(key), false, "the changed entry is dropped")
  assert.equal((await shell.request("/assets/vendor-b2.js")).status, 200, "other files still load offline")

  // Still offline and now missing: the request fails instead of reaching for unverified bytes.
  assert.equal((await shell.request(key)).status, 503)

  shell.state.online = true
  const repaired = await shell.request(key)
  assert.equal(repaired.status, 200)
  assert.equal(sha384(Buffer.from(await repaired.arrayBuffer())), shell.pins[key])
  assert.equal(sha384(store.get(key).bytes), shell.pins[key], "the verified bytes are cached again")
  assert.equal(shell.state.requests.at(-1), key + " reload", "the repair bypasses the HTTP cache")

  // The cache and the network both changed: nothing verifiable is left, so nothing is served.
  poison()
  shell.network.set(key, { bytes: Buffer.from("steal()"), type: "text/javascript" })
  assert.equal((await shell.request(key)).status, 503)
  assert.equal(store.has(key), false)
})

const built = fileURLToPath(new URL("../dist/", import.meta.url))
test("the built client is sealed", { skip: !existsSync(join(built, "sw.js")) && "run the build first" }, async () => {
  const html = await readFile(join(built, "index.html"), "utf8")
  const onDisk = await pinsOf(built)
  const tags = tagPins(html)
  const modules = Object.keys(onDisk).filter(path => /\.m?js$/.test(path) && path !== "/sw.js")
  assert.ok(modules.length > 1)
  for (const path of Object.keys(onDisk)) assert.equal(onDisk[path], sha384(await readFile(join(built, path))), path)
  assert.deepEqual(importMap(html).integrity, Object.fromEntries(modules.map(path => [path, onDisk[path]])))
  for (const path of Object.keys(onDisk)) {
    if (path.endsWith(".css") || (path.startsWith("/assets/") && path.endsWith(".js"))) {
      assert.equal(tags[path], onDisk[path], path + " is pinned by a tag in index.html")
    }
  }
  const worker = await readFile(join(built, "sw.js"), "utf8")
  const pins = JSON.parse(/^const pins = (.*);$/m.exec(worker)[1])
  delete onDisk["/sw.js"]
  onDisk["/"] = onDisk["/index.html"]
  delete onDisk["/index.html"]
  assert.deepEqual(pins, onDisk)
  // The pins compiled into the scripts are the pins of the emitted interpreter and renderer.
  const scripts = (await Promise.all(modules.filter(path => path.startsWith("/assets/")).map(path => readFile(join(built, path), "utf8")))).join("\n")
  for (const artifact of ["runtime/wasmi.wasm", "public/raylib/arcade.mjs", "public/raylib/arcade.wasm"]) {
    const pin = sha384(await readFile(new URL("../" + artifact, import.meta.url)))
    assert.ok(scripts.includes(pin), artifact + " is pinned inside the bundle")
    assert.ok(Object.values(pins).includes(pin), artifact + " is emitted unchanged")
  }
})
