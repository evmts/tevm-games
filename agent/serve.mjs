import { INVITE_PATH, invitePage } from "../src/invite.ts"
import { conversationPath } from "../worker/conversation-http.ts"
import { nativeReleaseResponse } from "../worker/native-release.ts"
import { createServer } from "node:http"
import { access, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { openHost } from "./host.mjs"
import { openGuestTables } from "./guest.mjs"

const app = dirname(dirname(fileURLToPath(import.meta.url)))
const directory = process.env.ARCADE_DATA_DIR || join(homedir(), ".tevm-games")
const files = new URL("../dist/", import.meta.url)
// Starting needs only the built client. No compiler runs here.
await access(new URL("index.html", files)).catch(() => {
  console.error("The client is not built. Run the build script once, then start again.")
  process.exit(1)
})
const host = await openHost(directory)
const guests = await openGuestTables(directory)
const types = { ".html":"text/html", ".js":"text/javascript", ".mjs":"text/javascript", ".css":"text/css", ".svg":"image/svg+xml",
  ".webmanifest":"application/manifest+json", ".wasm":"application/wasm", ".png":"image/png" }
const server = createServer(async (req,res) => {
  const fail = (code, text) => { res.writeHead(code,{"content-type":"text/plain"}); res.end(text) }
  const authority = "127.0.0.1:" + server.address().port
  if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== "http://" + authority)) return fail(403, "Unknown origin.")

  try {
    const {pathname,search} = new URL(req.url, "http://" + authority)
    const release = nativeReleaseResponse(pathname,req.method)
    if (release) { res.writeHead(release.status,Object.fromEntries(release.headers)); res.end(await release.text()); return }
    if (/^\/api\/matches\/8453:0x[a-f0-9]{40}:[1-9][0-9]{0,17}(?:\/events)?$/.test(pathname)) {
      if (!host.network) return fail(503,"Base lobbies are offline.")
      let body = ""
      for await (const chunk of req) {
        body += chunk.toString()
        if (body.length > 32768) return fail(413,"Event too large.")
      }
      const reply = await host.network.relay({method:req.method,path:pathname.slice(4),body:body || null})
      res.writeHead(reply.status,{"content-type":"application/json"}); res.end(reply.body)
      return
    }
    if (conversationPath(pathname)) {
      res.writeHead(501,{"content-type":"application/json","cache-control":"no-store"})
      res.end(JSON.stringify({error:"Agent chat needs the hosted arcade at games.tevm.sh. Here, choose Create to connect your agent over MCP."}))
      return
    }
    if (/^\/api\/tables\/0x[a-f0-9]{32}(?:\/(?:join|events|rematch))?$/.test(pathname)) {
      let body = ""
      for await (const chunk of req) {
        body += chunk.toString()
        if (body.length > 32768) return fail(413,"Request too large.")
      }
      const reply = await guests.handle({method:req.method,path:pathname.slice(4)+search,body:body || null})
      res.writeHead(reply.status,{"content-type":"application/json","cache-control":"no-store"}); res.end(reply.body)
      return
    }
    if (req.method !== "GET") return fail(405,"Only GET is supported.")
    if (pathname === "/downloads/replay.mjs") {
      res.writeHead(200,{"content-type":"text/javascript","content-disposition":"attachment; filename=replay.mjs","x-content-type-options":"nosniff"})
      res.end(await readFile(new URL("replay.mjs",import.meta.url)))
      return
    }
    const invited = INVITE_PATH.exec(pathname)
    if (invited) {
      const html = await readFile(new URL("index.html",files),"utf8")
      res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-cache","x-content-type-options":"nosniff"})
      res.end(invitePage(html,invited[1],"http://"+authority))
      return
    }
    if (pathname.startsWith("/api/")) {
      let value
      if (pathname === "/api/network") {
        // The hosted arcade gives the same answer, so a client can tell "no paid tables" from a missing route.
        if (!host.network) return fail(503,"Base lobbies are offline.")
        value = host.network.settings
      }
      else if (pathname === "/api/agent") {
        value = { mcpServers: { arcade: { command: process.execPath, args: [
          "--import",import.meta.resolve("vibelang/register"),join(app,"agent/mcp.mjs")
        ], env: { ARCADE_DATA_DIR:directory, ...(host.network ? { ARCADE_PUBLIC_NETWORK:JSON.stringify(host.network.settings), ARCADE_RELAY_URL:"http://"+authority+"/api" } : {}) } } } }
      } else if (pathname === "/api/catalog") value = host.localListings().filter(game => !host.builtinIds.has(game.id))
      else if (/^\/api\/catalog\/0x[0-9a-f]{64}$/.test(pathname)) value = await host.call("game/rules", {game:pathname.slice(13)})
      else return fail(404, "Unknown resource.")
      res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"}); res.end(JSON.stringify(value))
    } else {
      const path = pathname === "/" ? "index.html" : pathname.slice(1)
      if (!/^[a-zA-Z0-9_./-]+$/.test(path) || path.split("/").some(s=>s===".." || s===".")) return fail(404,"Not found.")
      const body = await readFile(new URL(path,files))
      res.writeHead(200,{"content-type":types[extname(path)] || "application/octet-stream","x-content-type-options":"nosniff"}); res.end(body)
    }
  } catch { fail(404,"Not found.") }
})
server.listen(Number(process.env.ARCADE_PORT || 4376),"127.0.0.1",()=>console.log("Arcade is running at http://127.0.0.1:" + server.address().port))
async function stop() { server.closeAllConnections(); server.close(); await guests.close(); await host.close() }
process.once("SIGINT",stop); process.once("SIGTERM",stop)
