import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

const guide = await readFile(new URL("../docs/sync.md", import.meta.url), "utf8")
const core = await readFile(new URL("../sync/sync.mjs", import.meta.url), "utf8")
const blocks = (language) => [...guide.matchAll(new RegExp("^```" + language + "\\n([\\s\\S]*?)^```", "gm"))].map((match) => match[1])

/** The guide's files as a reader would save them, next to a copied `sync/sync.mjs`. */
async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "sync-docs-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "sync"))
  await writeFile(join(root, "sync/sync.mjs"), core)
  for (const code of blocks("js")) await writeFile(join(root, /^\/\/ (\S+\.mjs)\n/.exec(code)[1]), code)
  return root
}

test("the quickstart prints what the guide says", async (t) => {
  const root = await project(t)
  const { stdout } = await promisify(execFile)(process.execPath, ["quickstart.mjs"], { cwd: root, timeout: 10_000 })
  assert.equal(stdout, blocks("text")[0])
})

test("the guide's server and browser code survive a lost answer, a reload and a wrong seat", async (t) => {
  const root = await project(t)
  const { matchHandler, httpTransport } = await import(pathToFileURL(join(root, "http.mjs")))
  const { openMatch } = await import(pathToFileURL(join(root, "match.mjs")))
  const rules = {
    initial: { total: 0, next: 0 },
    step: (state, seat, data) => seat === state.next
      ? { ok: true, state: { total: state.total + data, next: 1 - seat } }
      : { ok: false, reason: "It is not your turn." }
  }
  const log = []
  const handler = matchHandler({
    rules,
    seatOf: (request) => Number(request.headers.get("authorization")),
    store: {
      read: async () => [...log],
      append: async (move) => { if (log[move.turn]) throw new Error("That turn exists."); log[move.turn] = move }
    }
  })
  let mode = "up"
  const kept = new Map()
  const replaced = { fetch: globalThis.fetch, localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"), addEventListener: globalThis.addEventListener }
  t.after(() => {
    globalThis.fetch = replaced.fetch
    globalThis.addEventListener = replaced.addEventListener
    if (replaced.localStorage) Object.defineProperty(globalThis, "localStorage", replaced.localStorage)
    else delete globalThis.localStorage
  })
  globalThis.fetch = async (url, init) => {
    if (mode === "down") throw new TypeError("fetch failed")
    const answer = await handler(new Request(new URL(url, "http://match.test"), init))
    if (mode === "deaf" && init?.method === "POST") throw new TypeError("fetch failed")
    return answer
  }
  globalThis.addEventListener = () => {}
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: (key) => kept.get(key) ?? null, setItem: (key, text) => { kept.set(key, text) } }
  })

  const open = () => {
    const drawn = []
    const replica = openMatch({ rules, matchId: "7", seat: 0, token: "0", draw: (view) => drawn.push(view.state.total) })
    t.after(() => replica.close())
    return { replica, drawn }
  }
  const first = open()
  await first.replica.sync()
  mode = "deaf"
  assert.equal(first.replica.play(2).ok, true)
  assert.equal(first.drawn.at(-1), 2)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(log.length, 1, "the server took the move and its answer was lost")
  mode = "down"
  first.replica.close()

  const second = open()
  assert.equal(second.drawn.at(-1), 2, "the reload shows the move before any request finishes")
  mode = "up"
  await second.replica.sync()
  assert.equal(second.replica.view().undecided, 0)
  assert.equal(second.replica.view().outcomes.length, 0)
  assert.equal(log.length, 1)

  const thief = httpTransport("/matches/7", "0")
  assert.equal((await thief.push({ id: "x", turn: 1, seat: 1, data: 1 })).status, "refused")
  assert.equal(log.length, 1)
})
