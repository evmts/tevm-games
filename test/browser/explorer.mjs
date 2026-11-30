// Exercises the public mount with a real Base RPC in isolated Chromium.
// PLAYWRIGHT_MODULE can point to the operator's existing browser-test installation.
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { once } from "node:events"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import { plugins } from "../../scripts/bundle-plugins.ts"

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const root = fileURLToPath(new URL("../../", import.meta.url))
const tx = "0x6713b7dbd90a01da6d17cbbe59768afecc8d681ee01031adc4545851ca8ad05a"
const address = "0xc518d65b3c1685d1e3198aff60045835598f719c"
const input = "virtual:explorer-browser"
const replayPath = process.env.ARCADE_EXPLORER_REPLAY_MODULE || fileURLToPath(new URL("../../src/wallet/replay.ts",import.meta.url))
const replayEnabled = existsSync(replayPath)
const result = await build({
  root,configFile:false,logLevel:"warn",
  resolve:{dedupe:["effect","vibelang-runtime"]},
  worker:{format:"es",plugins:()=>[...plugins]},
  plugins:[...plugins,{
    name:"explorer-mount-test",
    resolveId(id) { if(id===input) return "\0"+input },
    load(id) {
      if(id!=="\0"+input) return
      const replay = replayEnabled ? 'import {replayBaseTransaction as replay} from '+JSON.stringify(replayPath)+';' : 'const replay = undefined;'
      return 'import "/src/styles.css"; import {mountExplorer} from "/src/explorer/index.ts"; '+replay+' window.cleanup = mountExplorer(document.querySelector("main"),undefined,{replay});'
    }
  }],
  build:{write:false,target:"es2022",rollupOptions:{input},minify:true}
})
const entries = result.output
const script = entries.find(item=>item.type==="chunk" && item.isEntry)
const css = entries.filter(item=>item.type==="asset" && item.fileName.endsWith(".css"))
const server = createServer((req,res)=>{
  const key = (req.url || "/").slice(1)
  if (!key) {
    res.setHeader("content-type","text/html")
    res.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">'+css.map(file=>'<link rel="stylesheet" href="/'+file.fileName+'">').join("")+'</head><body><main></main><script type="module" src="/'+script.fileName+'"></script></body></html>')
    return
  }
  const item = entries.find(entry=>entry.fileName===key)
  if (!item) {res.writeHead(404).end();return}
  res.setHeader("content-type",item.type==="chunk" ? "application/javascript" : "text/css")
  res.end(item.type==="chunk" ? item.code : item.source)
}).listen(0,"127.0.0.1")
await once(server,"listening")
let browser, page
const failures = []
try {
  browser = await chromium.launch({headless:true})
  const context = await browser.newContext({viewport:{width:375,height:800}})
  page=await context.newPage()
  page.setDefaultTimeout(45000)
  page.on("pageerror",error=>failures.push(error.message))
  page.on("request",req=>{
    if(new URL(req.url()).hostname === "mainnet.base.org" && ("traceparent" in req.headers() || "b3" in req.headers())) failures.push("Unexpected cross-origin trace header")
  })
  page.on("requestfailed",req=>{
    const reason = req.failure()?.errorText
    // Route changes cancel superseded fetches and completing a replay closes its worker.
    if (reason !== "net::ERR_ABORTED") failures.push(new URL(req.url()).host+" "+reason)
  })
  const app = "http://127.0.0.1:"+server.address().port
  await page.goto(app+"/#/explorer/"+tx)
  await page.getByRole("heading",{name:"Transaction",exact:true}).or(page.getByRole("alert")).waitFor()
  assert.equal(await page.getByRole("alert").count(),0)
  assert.equal(await page.locator(".be-section details").count(),3)
  await page.locator(".be-section details summary").first().click()
  assert.ok(await page.getByText("Topic 0",{exact:true}).first().isVisible())
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole("link",{name:address,exact:true}).first().click()
  await page.getByRole("heading",{name:"Address",exact:true}).waitFor()
  assert.match(await page.locator(".be-range").innerText(),/Direct transactions only/)
  await page.getByRole("link",{name:"Older blocks"}).click()
  await page.waitForURL(/before=/)
  await page.getByRole("heading",{name:"Address",exact:true}).waitFor()
  const search = page.getByRole("searchbox")
  await search.fill("45000000")
  await search.press("Enter")
  await page.getByRole("heading",{name:"Block #45,000,000",exact:true}).waitFor()
  await page.getByRole("link",{name:"Next page"}).click()
  await page.waitForURL(/page=2/)
  await page.getByRole("link",{name:"Previous page"}).waitFor()
  await page.getByRole("link",{name:"Base mainnet",exact:true}).click()
  await page.getByRole("heading",{name:"Recent blocks",exact:true}).waitFor()
  assert.equal(await page.locator("tbody tr").count(),8)
  if (replayEnabled) {
    // This 21,000-gas transfer is the first user transaction in the block.
    await search.fill("0x92984ca9700a6235df5988792f3cc8cf437e10d6f1bff588f2bb37f23776a386")
    await search.press("Enter")
    await page.getByRole("button",{name:"Replay locally"}).click()
    await page.locator(".be-replay").getByRole("status").filter({hasText:/succeeded.*gas.*call/i}).or(page.locator(".be-replay [role=alert]")).waitFor({timeout:60000})
    assert.equal(await page.locator(".be-replay [role=alert]").count(),0)
    console.log("Local Tevm replay:",await page.locator(".be-replay [role=status]").innerText())
  }
  await search.fill("bad input")
  await search.press("Enter")
  await page.getByRole("alert").filter({hasText:"Enter a block number"}).waitFor()
  await context.setOffline(true)
  await page.getByRole("alert").filter({hasText:"offline"}).waitFor()
  await context.setOffline(false)
  await page.getByRole("alert").filter({hasText:"Enter a block number"}).waitFor()
  await page.evaluate(()=>window.cleanup())
  assert.equal(await page.locator(".be-explorer").count(),0)
  assert.deepEqual(failures,[])
  console.log("Chromium passed: real Base receipt logs, address range pagination, keyboard search, block pages, offline/reconnect and unmount.")
} catch (error) {
  console.error("Explorer browser failure", {route:page ? new URL(page.url()).hash : "", errors:failures, text:await page?.locator("main").innerText({timeout:3000}).catch(()=>"")})
  throw error
} finally {
  await browser?.close()
  server.close()
}
