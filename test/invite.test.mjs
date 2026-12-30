// The page a chat previews when somebody pastes an invitation.
import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import test from "node:test"
import { INVITE_PATH, inviteLink, invitePage } from "../src/invite.ts"
import { startWorker } from "./worker.mjs"

const index = await readFile(new URL("../index.html", import.meta.url), "utf8")
const tagsOf = html => {
  const tags = {}
  for (const [, key, value] of html.matchAll(/<meta (?:name|property)="(description|og:[^"]+|twitter:[^"]+)" content="([^"]*)"/g)) {
    assert.ok(!Object.hasOwn(tags, key), `Duplicate preview tag: ${key}`)
    tags[key] = value
  }
  return tags
}
const scripts = html => html.match(/<(?:script|link)\b[^>]*>/g)

test("an invitation page names the game and changes nothing that loads", async () => {
  for (const [game, name] of [["volley", "Volley"], ["lines", "Lines"], ["takeaway", "Takeaway"]]) {
    const page = invitePage(index, game, "https://arcade.test"), tags = tagsOf(page)
    assert.match(page, new RegExp(`<title>Play ${name} with me</title>`))
    assert.equal(tags["og:title"], `Play ${name} with me`)
    assert.match(tags.description, /^Free, in the browser\. No account, wallet or download\. /)
    assert.equal(tags["og:description"], tags.description)
    assert.equal(tags["og:url"], `https://arcade.test/play/${game}`)
    assert.equal(tags["og:image"], `https://arcade.test/invite/${game}.png`)
    assert.equal(tags["og:image:alt"], `A ${name} board`)
    assert.equal(tags["twitter:card"], "summary_large_image")
    for (const key of ["title", "description", "image", "image:alt"]) {
      assert.equal(tags[`twitter:${key}`], tags[`og:${key}`])
    }
    const image = await readFile(new URL(`../public/invite/${game}.png`, import.meta.url))
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [1200, 630])
    assert.deepEqual(scripts(page), scripts(index))
    assert.equal(page.match(/<title>/g).length, 1)
  }
  // The address of a request reaches the page, so it must not reach the markup.
  assert.deepEqual(scripts(invitePage(index, "volley", 'https://a"><script>')), scripts(index))
})

test("the table is in the fragment, so no server or chat preview receives it", () => {
  const link = new URL(inviteLink("https://arcade.test", "volley", "0x" + "ab".repeat(16)))
  assert.match(link.pathname, INVITE_PATH)
  assert.equal(link.pathname + link.search, "/play/volley")
  assert.equal(link.hash, "#/games/t/0x" + "ab".repeat(16))
})

const built = new URL("../dist/index.html", import.meta.url)
test("the Worker serves the sealed page with the preview", { timeout: 60_000 }, async t => {
  const html = existsSync(built) ? await readFile(built, "utf8") : index
  const asked = []
  const assets = createServer((request, response) => {
    asked.push(request.url)
    response.writeHead(request.url === "/" ? 200 : 404, { "content-type": "text/html" }).end(html)
  }).listen(0, "127.0.0.1")
  await once(assets, "listening")
  t.after(() => { assets.closeAllConnections(); assets.close() })
  const api = await startWorker(t, null, undefined, "127.0.0.1:" + assets.address().port)
  const reply = await fetch(new URL("/play/volley", api))
  assert.equal(reply.headers.get("content-type"), "text/html; charset=utf-8")
  const page = await reply.text()
  const tags = tagsOf(page)
  assert.equal(tags["og:image"], new URL("/invite/volley.png", api).href)
  assert.equal(tags["twitter:image"], tags["og:image"])
  assert.equal(tags["og:url"], new URL("/play/volley", api).href)
  assert.deepEqual(scripts(page), scripts(html))
  const head = await fetch(new URL("/play/volley", api), { method: "HEAD" })
  assert.deepEqual([head.status, await head.text()], [200, ""])
  assert.deepEqual(asked, ["/", "/"])
  assert.equal((await fetch(new URL("/play/chess", api))).status, 404)
})
