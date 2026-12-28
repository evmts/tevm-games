// Loads the real store and explorer mount through Vite, with their UI, network and wallet imports stubbed.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { Effect, Layer } from "effect"
import { createServer } from "vite"

const stubs = {
  "../games.ts": "export const GAME_KINDS = []; export const GAME_COPY = {}",
  "../platform.ts": `export const browserPlatform = {
    readStorage: key => key === "arcade.onboarded" ? "web" : null, writeStorage() {}, applyTheme() {}, async copyText() {}
  }`,
  "../wallet/browser.ts": "export {}",
  "../utilities/index.ts": "export const utilities = []; export const mountUtility = () => () => {}",
  "../explorer/index.ts": "export const mountExplorer = () => () => {}",
  "./model.vibe": `export const explorerPath = "#/explorer"; export const href = () => explorerPath`,
  "../wallet/base-rpc.vibe": "export const publicBaseTransport = () => globalThis.explorerStub.transport",
  "@effect/ui/html": "export const BrowserHost = { mountEffect: () => globalThis.explorerStub.mount }",
  "./View.vibe": `export const ExplorerView = {}; export const Msg = { Changed: value => value }
    export const waiting = source => ({ phase: "loading", message: "", source, replay: "hidden", replayResult: "", data: {} })`,
  "./reader.vibe": "export const readExplorer = input => globalThis.explorerStub.read(input)",
  "./explorer.css": "export {}"
}
const names = Object.keys(stubs)
const prefix = "\0arcade-stub-"

let server, HomeStore, walletBusy, mountExplorer
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
const until = async (check) => {
  for (let tries = 0; tries < 100; tries += 1) {
    if (check()) return
    await settle()
  }
  assert.fail("condition was not reached")
}
const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
const connection = (online) => {
  navigator.onLine = online
  window.dispatchEvent(new Event(online ? "online" : "offline"))
}

before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    appType: "custom",
    logLevel: "error",
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    ssr: { noExternal: ["@effect/ui"] },
    plugins: [{
      name: "arcade-stubs",
      enforce: "pre",
      resolveId: (source) => names.includes(source) ? prefix + names.indexOf(source) : undefined,
      load: (id) => id.startsWith(prefix) ? stubs[names[Number(id.slice(prefix.length))]] : undefined
    }]
  })
  define("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, scrollTo() {} }))
  define("navigator", { onLine: true })
  define("location", {
    protocol: "http:", hostname: "localhost", origin: "http://localhost", href: "http://localhost/", hash: "#/"
  })
  define("document", { createElement: () => ({ remove() {} }) })
  define("requestAnimationFrame", () => 0)
  define("Element", class {})
  ;({ HomeStore, walletBusy } = await server.ssrLoadModule("/src/home/store.ts"))
  ;({ mountExplorer } = await server.ssrLoadModule("/src/explorer/index.ts"))
})
after(() => server?.close())

const explorer = (t, read, options) => {
  const screens = []
  let reads = 0
  navigator.onLine = true
  globalThis.explorerStub = {
    transport: Layer.empty,
    mount: Effect.succeed({ send: ({ screen }) => screens.push(screen) }),
    read: () => read(++reads)
  }
  const host = Object.assign(new EventTarget(), { append() {} })
  t.after(mountExplorer(host, "", options))
  return { host, screens, reads: () => reads, phase: () => screens.at(-1)?.phase }
}
const page = { title: "Recent blocks", subtitle: "", fields: [] }

test("a loaded explorer report survives losing and regaining the connection", async (t) => {
  const view = explorer(t, () => Effect.succeed(page))
  await until(() => view.phase() === "ready")
  const shown = view.screens.length
  connection(false)
  await settle()
  assert.equal(view.phase(), "ready")
  connection(true)
  await settle()
  assert.equal(view.screens.length, shown)
  assert.equal(view.reads(), 1)
})

test("an interrupted explorer read reports offline and restarts when online", async (t) => {
  const view = explorer(t, (attempt) => attempt === 1 ? Effect.never : Effect.succeed(page))
  await until(() => view.reads() === 1)
  connection(false)
  await until(() => view.phase() === "error")
  connection(true)
  await until(() => view.phase() === "ready")
  assert.equal(view.reads(), 2)
})

const homeStore = (t) => {
  location.hash = "#/"
  const store = new HomeStore({ hidden: true, replaceChildren() {} }, { querySelector: () => null })
  t.after(() => store.dispose())
  return store
}
const snapshot = () => ({ address: null, chainId: null, balance: null, usdc: null, error: null, pending: false, providers: [] })

test("a failed local replay shows the reason it was given, and can be tried again", async (t) => {
  const report = { title: "Transaction", subtitle: "0x" + "ab".repeat(32), fields: [{ name: "Block" }] }
  const button = Object.assign(new Element(), { closest: selector => selector === "[data-be-replay]" ? button : null })
  const answers = [new Error("Local replay timed out while reading Base state."), "not an error", { status: "success", gasUsed: "21000", calls: 1 }]
  const view = explorer(t, () => Effect.succeed(report), {
    replay: async () => { const next = answers.shift(); if (next.status) return next; throw next }
  })
  await until(() => view.screens.at(-1)?.replay === "ready")
  const press = async phase => {
    const event = new Event("click")
    Object.defineProperty(event, "target", { value: button })
    const before = view.screens.length
    view.host.dispatchEvent(event)
    await until(() => view.screens.length === before + 2)
    assert.equal(view.screens.at(-1).replay, phase)
    return view.screens.at(-1).replayResult
  }
  assert.equal(await press("failed"), "Local replay could not complete. Local replay timed out while reading Base state.")
  assert.equal(await press("failed"), "Local replay could not complete. The historical state or transaction type may be unavailable.")
  assert.equal(await press("done"), "Replay succeeded · 21,000 gas · 1 call")
})

test("discovery runs once after a failed wallet load later succeeds", async (t) => {
  const store = homeStore(t)
  let loads = 0
  let discoveries = 0
  store.importWallet = async () => {
    loads += 1
    if (loads === 1) {
      store.walletPhase = "failed"
      return
    }
    store.walletModule = { walletSnapshot: snapshot, discoverWallets: () => { discoveries += 1 } }
    store.walletPhase = "ready"
  }
  store.enter(false)
  await settle()
  assert.equal(discoveries, 0)
  for (const hash of ["#/explorer", "#/", "#/explorer", "#/"]) {
    location.hash = hash
    store.routeChanged()
    await settle()
  }
  assert.equal(loads, 2)
  assert.equal(discoveries, 1)
})

test("Disconnect is unavailable exactly while the store would ignore it", async (t) => {
  const store = homeStore(t)
  let finish
  let disconnects = 0
  store.walletModule = {
    walletSnapshot: snapshot,
    refreshWallet: () => new Promise((resolve) => { finish = resolve }),
    disconnectWallet: () => { disconnects += 1 }
  }
  store.walletPhase = "ready"
  store.applyIntent({ kind: "refresh", id: "" })
  assert.equal(store.snapshot().wallet.action, "refresh")
  assert.equal(walletBusy(store.snapshot().wallet.action), true)
  store.applyIntent({ kind: "disconnect", id: "" })
  await settle()
  assert.equal(disconnects, 0)

  finish()
  await settle()
  assert.equal(walletBusy(store.snapshot().wallet.action), false)
  store.applyIntent({ kind: "disconnect", id: "" })
  await settle()
  assert.equal(disconnects, 1)
})

test("the Disconnect button uses the store's busy rule", () => {
  const source = readFileSync(new URL("../src/home/Home.vibe", import.meta.url), "utf8")
  assert.match(source, /request\("disconnect"\), walletBusy\(wallet\.action\)\)/)
})
