// Chromium against the built client, with one file changed after the build sealed it.
// Run after `bun run build`:  node test/browser/integrity.mjs
// The static server below stands in for a host or cache that serves changed bytes.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { appendFile, cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { fileURLToPath } from "node:url"

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const dist = fileURLToPath(new URL("../../dist/", import.meta.url))
const html = await readFile(join(dist, "index.html"), "utf8")
const entry = /<script type="module"[^>]* src="([^"]+)"/.exec(html)[1]
const assets = await readdir(join(dist, "assets"))
const chunks = assets.filter(name => name.endsWith(".js")).map(name => "/assets/" + name).filter(path => path !== entry)
const interpreter = "/assets/" + assets.find(name => /^wasmi.*\.wasm$/.test(name))
assert.ok(chunks.length > 0, "the build has chunks besides its entry")

const MARK = "\n;globalThis.__tampered = true\n"
// An empty custom section. The module stays valid WebAssembly, so only its pin can refuse it.
const SECTION = Uint8Array.of(0, 2, 1, 0x78)
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm" }

async function serve(directory) {
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://127.0.0.1")
    try {
      if (pathname.startsWith("/api/") || pathname.includes("..")) throw new Error("Not found.")
      const body = await readFile(join(directory, pathname === "/" ? "index.html" : pathname))
      response.writeHead(200, { "content-type": types[extname(pathname)] || (pathname === "/" ? "text/html" : "application/octet-stream"), "cache-control": "no-store" })
      response.end(body)
    } catch {
      response.writeHead(404, { "content-type": "text/plain" })
      response.end("Not found.")
    }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  return { url: "http://127.0.0.1:" + server.address().port, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }) }
}

const browser = await chromium.launch({ headless: true })
const passed = []

/** Runs `check` on a fresh browser profile against a copy of the build that `tamper` changed. */
async function scenario(name, tamper, check) {
  const directory = await mkdtemp(join(tmpdir(), "arcade-tamper-"))
  await cp(dist, directory, { recursive: true })
  await tamper(path => join(directory, path))
  const server = await serve(directory)
  const context = await browser.newContext({ colorScheme: "light", reducedMotion: "reduce" })
  try {
    const page = await context.newPage()
    const requests = []
    page.on("request", request => requests.push(new URL(request.url()).pathname))
    await check({ page, context, url: server.url, requests, file: path => join(directory, path) })
    passed.push(name)
  } catch (error) {
    error.message = name + ": " + error.message
    throw error
  } finally {
    await context.close()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }
}

const home = page => page.getByRole("heading", { name: "Explore games" })
const tamperedRan = page => page.evaluate(() => globalThis.__tampered === true)
const until = async (page, condition) => {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) return
    await page.waitForTimeout(50)
  }
  throw new Error("Timed out.")
}
const controlled = page => page.evaluate(async () => {
  await navigator.serviceWorker.ready
  if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }))
})

try {
  await scenario("clean build", async () => {}, async ({ page, url }) => {
    await page.goto(new URL("/#/games",url).href)
    await home(page).waitFor()
    await page.locator(".game", { has: page.getByRole("heading", { name: "Lines" }) }).getByRole("button", { name: "Practice" }).click()
    await page.locator('[data-move="0"]').waitFor()
    await page.locator("[data-stage] canvas").waitFor({ state: "visible" })
    const unpinned = await page.evaluate(() =>
      [...document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]')]
        .filter(element => !element.integrity).map(element => element.outerHTML))
    assert.deepEqual(unpinned, [], "every script, stylesheet and module preload on the page carries a pin")
  })

  await scenario("changed entry script", file => appendFile(file(entry), MARK), async ({ page, url }) => {
    const refused = page.waitForEvent("console", message => /integrity/i.test(message.text()))
    await page.goto(new URL("/#/games",url).href)
    await refused
    await page.waitForLoadState("load")
    assert.equal(await tamperedRan(page), false, "the changed script must not run")
    assert.equal(await home(page).count(), 0)
    assert.match(await page.locator("#root").innerText(), /Opening Arcade/)
  })

  await scenario("changed chunks", async file => { for (const chunk of chunks) await appendFile(file(chunk), MARK) }, async ({ page, url }) => {
    await page.goto(new URL("/#/games",url).href)
    await page.waitForLoadState("load")
    const outcomes = await page.evaluate(paths => Promise.all(paths.map(path => import(path).then(() => "ran", () => "refused"))), chunks)
    assert.deepEqual(outcomes, chunks.map(() => "refused"), "a changed chunk is refused on a first visit, before any worker exists")
    assert.equal(await tamperedRan(page), false)
  })

  await scenario("changed interpreter", file => appendFile(file(interpreter), SECTION), async ({ page, url, requests }) => {
    await page.goto(new URL("/#/games",url).href)
    await page.locator(".game", { has: page.getByRole("heading", { name: "Lines" }) }).getByRole("button", { name: "Practice" }).click({ timeout: 10000 }).catch(() => {})
    // The loader asks twice: once normally, once past the HTTP cache.
    await until(page, () => requests.filter(path => path === interpreter).length >= 2)
    await page.waitForTimeout(500)
    assert.equal(await page.locator("[data-move]").count(), 0, "no game runs on an interpreter that is not the pinned one")
  })

  for (const [name, path, change] of [
    ["changed renderer module", "/raylib/arcade.wasm", SECTION],
    ["changed renderer script", "/raylib/arcade.mjs", MARK]
  ]) {
    await scenario(name, file => appendFile(file(path), change), async ({ page, url }) => {
      await page.goto(new URL("/#/games",url).href)
      await home(page).waitFor()
      await page.locator(".game", { has: page.getByRole("heading", { name: "Lines" }) }).getByRole("button", { name: "Practice" }).click()
      await page.locator('[data-move="0"]').waitFor()
      await page.locator("[data-stage][hidden]").waitFor({ state: "attached" })
      assert.equal(await page.locator("[data-stage] canvas").count(), 0, "the changed renderer draws nothing")
      assert.equal(await tamperedRan(page), false)
      await page.locator('[data-move="4"]').click()
      await page.locator('[data-move="4"]').waitFor({ state: "detached" })
    })
  }

  await scenario("changed cache entry", async () => {}, async ({ page, context, url, file }) => {
    await page.goto(new URL("/#/games",url).href)
    await home(page).waitFor()
    await controlled(page)
    const cacheName = await page.evaluate(async path => {
      const name = (await caches.keys()).find(key => key.startsWith("tevm-arcade-"))
      await (await caches.open(name)).put(path, new Response("globalThis.__tampered = true", { headers: { "content-type": "text/javascript" } }))
      return name
    }, entry)
    await context.setOffline(true)
    assert.equal(await page.evaluate(async path => (await fetch(path)).status, entry), 503, "the changed entry is refused offline")
    await page.reload()
    await page.waitForLoadState("load")
    assert.equal(await tamperedRan(page), false)
    assert.equal(await home(page).count(), 0)
    assert.match(await page.locator("#root").innerText(), /Opening Arcade/)
    await context.setOffline(false)
    await page.reload()
    await home(page).waitFor()
    const restored = await page.evaluate(async ([name, path]) => (await (await caches.open(name)).match(path)).text(), [cacheName, entry])
    assert.equal(restored, await readFile(file(entry), "utf8"), "the release's own bytes are cached again")
    await context.setOffline(true)
    await page.reload()
    await home(page).waitFor()
  })

  await scenario("changed file at installation", file => appendFile(file("/icon.svg"), "<!-- changed -->"), async ({ page, url }) => {
    await page.goto(new URL("/#/games",url).href)
    await home(page).waitFor()
    const outcome = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.register("/sw.js")
      const worker = registration.installing || registration.waiting || registration.active
      const settled = () => worker.state === "redundant" || worker.state === "activated"
      if (!settled()) await new Promise(resolve => worker.addEventListener("statechange", () => { if (settled()) resolve() }))
      return { state: worker.state, caches: (await caches.keys()).filter(key => key.startsWith("tevm-arcade-")) }
    })
    assert.deepEqual(outcome, { state: "redundant", caches: [] }, "a worker that cannot verify the release never activates")
  })
  console.log("PASS Chromium integrity: " + passed.join(", ") + ".")
} finally {
  await browser.close()
}
