import { spawn } from "node:child_process"
import workerd from "workerd"
import { once } from "node:events"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

/** Run the production Worker bundle against this test's Anvil and its own SQLite Durable Object. */
export async function startWorker(test, config) {
  const directory = await mkdtemp(join(tmpdir(), "arcade-worker-"))
  test.after(() => rm(directory, { force:true, recursive:true }))
  const root = new URL("../", import.meta.url)
  const bundle = spawn(fileURLToPath(new URL("node_modules/.bin/vite", root)), ["build", "--config", "worker.vite.config.ts"], {cwd:root, stdio:"ignore"})
  const [status] = await once(bundle, "exit")
  if (status !== 0) throw Error("Worker build failed with status " + status)
  for (const name of ["worker.mjs", "wasmi.wasm"]) {
    await copyFile(new URL("worker-dist/" + name, root), join(directory, name))
  }
  const rpc = new URL(config.rpc)
  if (rpc.hostname !== "127.0.0.1") throw Error("The Worker test requires loopback Anvil")
  await mkdir(join(directory,"storage"))
  await writeFile(join(directory,"test.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "arcade", worker = (
      compatibilityDate = "2026-10-01", globalOutbound = "anvil",
      modules = [(name = "worker.mjs", esModule = embed "worker.mjs"), (name = "wasmi.wasm", wasm = embed "wasmi.wasm")],
      durableObjectNamespaces = [(className = "GameHub", uniqueKey = "tevm-games-integration", enableSql = true)],
      durableObjectStorage = (localDisk = "storage"),
      bindings = [(name = "NETWORK", text = ${JSON.stringify(JSON.stringify(config))}), (name = "MATCHES", durableObjectNamespace = (className = "GameHub"))]
    )),
    (name = "anvil", external = (address = ${JSON.stringify(rpc.host)}, http = ())),
    (name = "storage", disk = (path = "storage", writable = true))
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
