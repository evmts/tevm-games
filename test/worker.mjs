import { spawn } from "node:child_process"
import workerd from "workerd"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { OPENINGS } from "../worker/openings.ts"

// workerd has no rate limiter of its own. This one counts exactly and never opens a new window.
const LIMITER = `export default ({ allowed }) => {
  const used = new Map()
  return { async limit({ key }) { const n = (used.get(key) ?? 0) + 1; used.set(key, n); return { success: n <= allowed } } }
}`

/**
 * Run the production Worker bundle against this test's Anvil and its own SQLite Durable Object.
 * `assets` is the host and port that stands in for the static files.
 * `config` null is the hosted arcade before paid tables open: no network, and reads reach public Base.
 */
export async function startWorker(test, config, storageDirectory, assets) {
  const directory = await mkdtemp(join(tmpdir(), "arcade-worker-"))
  test.after(() => rm(directory, { force:true, recursive:true }))
  const root = new URL("../", import.meta.url)
  const bundle = spawn(fileURLToPath(new URL("node_modules/.bin/vite", root)), ["build", "--config", "worker.vite.config.ts", "--outDir",directory], {cwd:root, stdio:"ignore"})
  const [status] = await once(bundle, "exit")
  if (status !== 0) throw Error("Worker build failed with status " + status)
  const files = ["worker.mjs", ...(await readdir(directory)).filter(name => name !== "worker.mjs" && /^[A-Za-z0-9_.-]+\.(?:wasm|m?js)$/.test(name))]
  const rpc = config && new URL(config.rpc)
  if (rpc && rpc.hostname !== "127.0.0.1") throw Error("The Worker test requires loopback Anvil")
  const storage = storageDirectory ?? join(directory,"storage")
  await mkdir(storage,{recursive:true})
  await writeFile(join(directory,"test.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  extensions = [(modules = [(name = "test:limiter", internal = true, esModule = ${JSON.stringify(LIMITER)})])],
  services = [
    (name = "arcade", worker = (
      compatibilityDate = "2026-10-01", globalOutbound = "${rpc ? "anvil" : "internet"}",
      modules = [${files.map(name => `(name = "${name}", ${name.endsWith(".wasm") ? "wasm" : "esModule"} = embed "${name}")`).join(",")}],
      durableObjectNamespaces = [(className = "GameHub", uniqueKey = "tevm-games-integration", enableSql = true), (className = "ArcadeConversations", uniqueKey = "tevm-games-convo", enableSql = true), (className = "GuestTable", uniqueKey = "tevm-games-guest", enableSql = true)],
      durableObjectStorage = (localDisk = "storage"),
      bindings = [(name = "NETWORK", text = ${JSON.stringify(config ? JSON.stringify(config) : "")}), (name = "MATCHES", durableObjectNamespace = (className = "GameHub")), (name = "CONVERSATIONS", durableObjectNamespace = (className = "ArcadeConversations")), (name = "TABLES", durableObjectNamespace = (className = "GuestTable")), ${assets ? '(name = "ASSETS", service = "assets"), ' : ""}(name = "OPENINGS", wrapped = (moduleName = "test:limiter", innerBindings = [(name = "allowed", json = "${OPENINGS.limit}")]))]
    )),
    ${rpc ? `(name = "anvil", external = (address = ${JSON.stringify(rpc.host)}, http = ()))`
    : '(name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true)))'},
    ${assets ? `(name = "assets", external = (address = ${JSON.stringify(assets)}, http = ())),` : ""}
    (name = "storage", disk = (path = ${JSON.stringify(storage)}, writable = true))
  ], sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "arcade")]);`)
  const worker = spawn(workerd.default, ["serve","--control-fd","3","test.capnp"], {cwd:directory, stdio:["ignore","ignore","pipe","pipe"]})
  const finished = once(worker, "exit")
  test.after(async () => { worker.kill(); await finished })
  let errors = ""
  worker.stderr.on("data", chunk => { errors = (errors + chunk).slice(-4096) })
  test.after(() => { if (!test.passed && errors) test.diagnostic(errors) })
  const control = createInterface({ input:worker.stdio[3] })
  const [line] = await Promise.race([once(control, "line"), finished.then(() => { throw Error("Worker exited: " + errors) })])
  return new URL("/api/", "http://127.0.0.1:" + JSON.parse(line).port)
}
