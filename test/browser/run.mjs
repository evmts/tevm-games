// Runs the Chromium suites against the built client, each on its own server.
//
//   bun run build && bun run test:browser                # every suite that needs no outside network
//   bun run test:browser -- guest commands               # only the named suites
//   bun run test:browser -- --network                    # also the suites that read public Base
//
// Playwright is not a dependency. Install it anywhere and point PLAYWRIGHT_MODULE at its index.mjs.
// Exit status: 0 when every suite passed, 1 when one failed, 2 for wrong usage.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, request as forward } from "node:http"
import { availableParallelism, tmpdir } from "node:os"
import { extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { startWorker } from "../worker.mjs"

const root = new URL("../../", import.meta.url)
const node = ["--import=vibelang/register"]
/**
 * `serve` names what answers the suite: `local` is `bun start`, `hosted` is the production Worker
 * bundle in workerd, and `own` means the suite starts what it needs. `network` reads public Base.
 * `alone` measures time, so nothing runs beside it.
 */
const suites = {
  arcade: { serve: "local" },
  byoa: { serve: "hosted", network: true },
  commands: { serve: "local", network: true },
  "conversation-recovery": { serve: "local" },
  explorer: { serve: "own", network: true },
  guest: { serve: "own" },
  integrity: { serve: "own" },
  offline: { serve: "own" },
  // The paid journeys need the contracts and matches that this Node test deploys on Anvil.
  "paid-seats": { serve: "own", file: "test/multiplayer.test.mjs", flags: ["--test"], env: { ARCADE_BROWSER_SEATS: "1" } },
  preview: { serve: "hosted" },
  "sync-lab": { serve: "own", alone: true },
  "utility-journeys": { serve: "local", network: true },
  view: { serve: "own" }
}
const TIMEOUT_MS = 300_000
const START_MS = 30_000

// Each child leads its own process group, so a suite that times out takes its Anvil and Chromium with it.
const groups = new Set()
function start(args, options) {
  const child = spawn(process.execPath, [...node, ...args], { cwd: root, detached: true, ...options })
  if (child.pid) groups.add(child.pid)
  return child
}
function end(child) {
  groups.delete(child.pid)
  try { process.kill(-child.pid, "SIGKILL") } catch { /* Every process of the group has ended. */ }
}
process.on("exit", () => { for (const pid of groups) end({ pid }) })
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1))

const words = process.argv.slice(2)
const names = words.filter(word => !word.startsWith("--"))
const unknown = [...names.filter(name => !Object.hasOwn(suites, name)), ...words.filter(word => word.startsWith("--") && word !== "--network")]
if (unknown.length > 0) {
  console.error(`Unknown: ${unknown.join(", ")}\nSuites: ${Object.keys(suites).join(", ")}\nOption: --network`)
  process.exit(2)
}
await access(new URL("dist/index.html", root)).catch(() => {
  console.error("The client is not built. Run `bun run build` first.")
  process.exit(2)
})
const chosen = names.length > 0 ? names : Object.keys(suites).filter(name => words.includes("--network") || !suites[name].network)

/** What a server needs to release when its suite ends. `startWorker` takes a node:test context, and this is its shape. */
function scope() {
  const cleanups = []
  return {
    passed: true, diagnostic: () => {}, after: work => cleanups.push(work),
    async close() { for (const work of cleanups.reverse()) await work() }
  }
}

async function local(owner) {
  const directory = await mkdtemp(join(tmpdir(), "arcade-browser-"))
  owner.after(() => rm(directory, { recursive: true, force: true }))
  const server = start(["agent/serve.mjs"], {
    stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, ARCADE_DATA_DIR: directory, ARCADE_PORT: "0" }
  })
  const ended = once(server, "exit")
  owner.after(async () => { end(server); await ended })
  return await new Promise((resolve, reject) => {
    server.once("exit", () => reject(new Error("The local arcade stopped.")))
    setTimeout(() => reject(new Error(`The local arcade did not start in ${START_MS / 1000} s.`)), START_MS).unref()
    server.stdout.on("data", chunk => {
      const url = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)
      if (url) resolve(url[0] + "/")
    })
  })
}

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".png": "image/png" }

/** `dist/` in front of the Worker, routed as Cloudflare routes `runWorkerFirst` in alchemy.run.ts. */
async function hosted(owner) {
  let worker
  const server = createServer(async (incoming, outgoing) => {
    const { pathname } = new URL(incoming.url, "http://arcade.test")
    if (/^\/(?:api|downloads|play)\//.test(pathname)) {
      const upstream = forward({ host: worker.hostname, port: worker.port, path: incoming.url, method: incoming.method, headers: incoming.headers },
        reply => { outgoing.writeHead(reply.statusCode, reply.headers); reply.pipe(outgoing) })
      upstream.on("error", () => outgoing.destroy())
      incoming.pipe(upstream)
      return
    }
    try {
      if (!/^\/[a-zA-Z0-9_./-]*$/.test(pathname) || pathname.includes("..")) throw new Error("path")
      const file = pathname === "/" ? "index.html" : pathname.slice(1)
      const body = await readFile(new URL("dist/" + file, root))
      outgoing.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body)
    } catch { outgoing.writeHead(404).end() }
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  // The Worker reads the page of an invitation back from the static files.
  worker = await startWorker(owner, null, undefined, `127.0.0.1:${server.address().port}`)
  owner.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${server.address().port}/`
}

async function run(name) {
  const suite = suites[name]
  const started = Date.now()
  const owner = scope()
  let output = ""
  let passed = false
  try {
    const url = suite.serve === "local" ? await local(owner) : suite.serve === "hosted" ? await hosted(owner) : null
    const child = start([...(suite.flags ?? []), suite.file ?? `test/browser/${name}.mjs`, ...(url ? [url] : [])],
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...suite.env } })
    const timer = setTimeout(() => {
      output += `\nStopped after ${TIMEOUT_MS / 1000} s.`
      end(child)
    }, TIMEOUT_MS)
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk })
    const [status] = await once(child, "close")
    clearTimeout(timer)
    end(child)
    passed = status === 0
  } catch (error) {
    output += "\n" + (error instanceof Error ? error.stack : error)
  } finally {
    owner.passed = passed
    await owner.close()
  }
  console.log(`${passed ? "PASS" : "FAIL"} ${name} (${Math.round((Date.now() - started) / 1000)} s)`)
  if (!passed) console.log(output.trim().split("\n").slice(-60).join("\n"))
  return passed
}

// Two suites at a time keep each page's timers honest on a small machine.
const queue = chosen.filter(name => !suites[name].alone)
const results = []
const lanes = Math.max(1, Math.min(2, Math.floor(availableParallelism() / 2)))
await Promise.all(Array.from({ length: lanes }, async () => {
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) results.push(await run(name))
}))
for (const name of chosen) if (suites[name].alone) results.push(await run(name))
const failed = results.filter(passed => !passed).length
console.log(failed === 0 ? `${results.length} browser suites passed.` : `${failed} of ${results.length} browser suites failed.`)
process.exit(failed === 0 ? 0 : 1)
