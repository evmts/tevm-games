import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { compileGame } from "../../scripts/compile-games.mjs"
import { AbiCodec } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Eip712Live } from "voltaire-effect/crypto"
import { Effect, Layer } from "effect"

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const cwd = new URL("../../",import.meta.url)
await import("vibelang/register")
const { nodeGameLayer } = await import("../../agent/runtime.mjs")
const { proofVector } = await import("../proof/vector.vibe")
const { lines } = JSON.parse(await readFile(new URL("generated/games.json",cwd),"utf8"))
const signed = await Effect.runPromise(proofVector(lines).pipe(
  Effect.provide(Layer.mergeAll(nodeGameLayer,Eip712Live,VoltaireAbiCodecLive))))
const rulesHash = await Effect.runPromise(AbiCodec.use(codec=>codec.keccak256(lines.runtime)).pipe(Effect.provide(VoltaireAbiCodecLive)))
const opening = {...signed.opening,rulesHash,openingHash:signed.expected.openingHash}
const matchId = [opening.chainId,opening.lobby,opening.gameId].join(":")
const archive = {matchId,opening,events:signed.events.map(move=>({
  seq:move.turn-1,seat:move.seat,moveData:move.data,signer:opening.seats[move.seat],signature:move.signature
}))}
const directory = await mkdtemp(join(tmpdir(),"arcade-browser-"))
// No public network, relay or inherited port: the client and the MCP host are local.
const env = {...process.env,ARCADE_DATA_DIR:directory,ARCADE_PORT:"0"}
for (const name of ["ARCADE_PUBLIC_NETWORK","ARCADE_RELAY_URL"]) delete env[name]

// An authored game: the Takeaway source with a seven-piece pile, compiled on its own.
const fixture = await mkdtemp(join(tmpdir(),"arcade-seven-"))
let runtime
try {
  const source = await readFile(new URL("games/takeaway.zig",cwd),"utf8")
  const seven = source.replace("pile: u8 = 13","pile: u8 = 7")
  assert.notEqual(seven,source)
  await copyFile(new URL("games/abi.zig",cwd),join(fixture,"abi.zig"))
  await writeFile(join(fixture,"seven.zig"),seven)
  runtime = compileGame(join(fixture,"seven.zig"))
} finally {
  await rm(fixture,{recursive:true,force:true})
}
const call = {jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"run",arguments:{
  code:'return done(await ctx.call("games/create",'+JSON.stringify({name:"Seven",description:"Take the last piece.",runtime})+'))'
}}}
const created = JSON.parse(execFileSync(process.execPath,["--import=vibelang/register","agent/mcp.mjs"],{cwd,env,input:JSON.stringify(call)+"\n",encoding:"utf8",stdio:["pipe","pipe","pipe"]}))
assert.equal(created.result.isError,undefined,created.result.content?.[0]?.text)
const server = spawn(process.execPath,["--import=vibelang/register","agent/serve.mjs"],{cwd,env,stdio:["ignore","pipe","pipe"]})
let browser
try {
  let log = ""
  server.stderr.on("data",data=>{log+=data})
  const url = await new Promise((resolve,reject)=>{
    server.once("exit",()=>reject(new Error("Local client exited. "+log)))
    server.stdout.on("data",data=>{const match=String(data).match(/http:\/\/127\.0\.0\.1:\d+/);if(match)resolve(match[0])})
  })
  browser = await chromium.launch({headless:true})
  const context = await browser.newContext({ colorScheme:"light", reducedMotion:"reduce" })
  // Count the frame callbacks the page's own code schedules and the browser really runs.
  // `__nextFrames` uses the untouched scheduler, so the test's own waits are not counted.
  await context.addInitScript(()=>{
    const schedule = window.requestAnimationFrame.bind(window)
    window.__frames = 0
    window.requestAnimationFrame = callback => schedule(time=>{ window.__frames += 1; callback(time) })
    window.__nextFrames = count => new Promise(resolve=>{
      const tick = () => { count -= 1; if (count <= 0) resolve(); else schedule(tick) }
      schedule(tick)
    })
  })
  const page = await context.newPage()
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  const screenshotDir = process.env.ARCADE_SCREENSHOT_DIR
  if (screenshotDir) await mkdir(screenshotDir,{recursive:true})
  const saveScreen = async name => {
    if (screenshotDir) await page.screenshot({path:join(screenshotDir,name+".png"),fullPage:true})
  }
  // Inspect pixels the browser composited. An empty RAF callback or a DOM fallback
  // can never pass this check. Test pixels in the canvas itself, excluding its controls.
  const boardPixels = async () => {
    const canvas = page.locator("[data-stage] canvas")
    await canvas.waitFor()
    await page.evaluate(()=>window.__nextFrames(2))
    const screenshot = await canvas.screenshot()
    const colours = await page.evaluate(async base64=>{
      const data = Uint8Array.from(atob(base64), c=>c.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([data],{type:"image/png"}))
      const probe = new OffscreenCanvas(bitmap.width,bitmap.height)
      const ctx = probe.getContext("2d")
      ctx.drawImage(bitmap,0,0)
      const pixels = ctx.getImageData(0,0,bitmap.width,bitmap.height).data
      const counts = new Map()
      for (let i=0;i<pixels.length;i+=4) {
        const rgb = pixels[i]*65536 + pixels[i+1]*256 + pixels[i+2]
        counts.set(rgb,(counts.get(rgb) || 0)+1)
      }
      return [...counts.values()].filter(n=>n>48).length
    },screenshot.toString("base64"))
    assert.ok(colours >= 3,"The raylib board should contain several painted surfaces.")
    return screenshot
  }
  const frames = () => page.evaluate(()=>window.__frames)
  // Resolves after the page ran at least one of its own frame callbacks past `before`,
  // and the browser presented two further frames.
  const drawnSince = async before => {
    await page.waitForFunction(count=>window.__frames > count,before)
    await page.evaluate(()=>window.__nextFrames(2))
  }
  await page.goto(url)
  await page.getByRole("heading",{name:"Explore games"}).waitFor()
  await page.getByRole("button",{name:/Theme: system/}).click()
  await page.getByRole("button",{name:/Theme: light/}).click()
  await page.getByRole("button",{name:/Theme: dark/}).waitFor()
  assert.equal(await page.locator("html").getAttribute("data-theme"),"dark")
  const card = page.locator("section.card").filter({has:page.getByRole("heading",{name:"Seven"})})
  await card.getByRole("link",{name:"Play"}).click()
  await page.getByRole("heading",{name:"Seven"}).waitFor()
  await page.getByRole("textbox").fill("0x02")
  await page.getByRole("button",{name:"Play as seat 0"}).click()
  await page.getByText("0x0501",{exact:true}).waitFor()
  await page.evaluate(async()=>{ await navigator.serviceWorker.ready })
  await context.setOffline(true)
  await page.reload()
  await page.getByText("0x0501",{exact:true}).waitFor()
  await page.getByRole("textbox").fill("0x03")
  await page.getByRole("button",{name:"Play as seat 1"}).click()
  await page.getByText("0x0200",{exact:true}).waitFor()
  await page.getByRole("link",{name:"Explore games"}).click()
  let before = await frames()
  await page.getByRole("button",{name:"Practice"}).first().click()
  await page.locator('[data-move="0"]').waitFor()
  await drawnSince(before)
  let lastBoard = await boardPixels()
  assert.match(await page.title(),/Arcade/)
  for (const move of [4,0]) {
    before = await frames()
    if (move===4) {
      const canvas = page.locator("[data-stage] canvas")
      const {width,height} = await canvas.boundingBox()
      await canvas.click({position:{x:width/2,y:height/2}})
      await page.mouse.move(0,0)
    } else {
      await page.locator('[data-move="0"]').focus()
      await page.keyboard.press("1")
    }
    await page.locator('[data-move="'+move+'"]').waitFor({state:'detached'})
    await drawnSince(before)
    const nextBoard = await boardPixels()
    assert.notDeepEqual(nextBoard,lastBoard,"A Lines move must change the rendered board.")
    lastBoard = nextBoard
  }
  await saveScreen("lines-dark")
  await page.reload()
  // The reload starts a new document, so its frame count starts at zero.
  await page.locator('[data-move="2"]').waitFor()
  await drawnSince(0)
  assert.equal(await page.locator('[data-move="0"]').count(),0)
  assert.equal(await page.locator('[data-move="4"]').count(),0)
  assert.equal(await page.locator("html").getAttribute("data-theme"),"dark")
  assert.deepEqual(await boardPixels(),lastBoard,"Offline replay must draw the same board.")
  await page.getByRole("button",{name:/Theme: dark/}).click()
  await page.getByRole("button",{name:/Theme: system/}).click()
  assert.notDeepEqual(await boardPixels(),lastBoard,"The raylib palette must follow the light theme.")
  await saveScreen("lines-light")
  await page.getByRole("button",{name:"Explore",exact:true}).click()
  const takeaway = page.locator("section.card").filter({has:page.getByRole("heading",{name:"Takeaway"})})
  await takeaway.getByRole("button",{name:"Practice"}).click()
  await page.getByText("13 of 13 left",{exact:true}).waitFor()
  const openingPile = await boardPixels()
  await page.getByRole("button",{name:"Take 3"}).click()
  await page.getByText("10 of 13 left",{exact:true}).waitFor()
  assert.notDeepEqual(await boardPixels(),openingPile,"Taking pieces must change the raylib pile.")
  await saveScreen("takeaway-light")
  // Restore a previously saved live seat on a disconnected page. Its channel
  // has a real EIP-712 signature and the same Zig rules as the browser.
  await page.evaluate(({matchId,archive})=>{
    localStorage.setItem("arcade.seat",JSON.stringify({matchId,game:"lines",seat:0}))
    localStorage.setItem("arcade.channel.v1."+matchId,JSON.stringify({archive,game:"lines"}))
  },{matchId,archive})
  await page.reload()
  await page.getByText("Confirmed",{exact:true}).waitFor()
  await page.getByRole("img",{name:"Row 1, column 2, seat 0"}).waitFor()
  await boardPixels()
  await page.evaluate(id=>{
    const key = "arcade.channel.v1."+id
    const saved = JSON.parse(localStorage.getItem(key))
    saved.archive.events[0].moveData = "0x02"
    localStorage.setItem(key,JSON.stringify(saved))
  },matchId)
  await page.reload()
  await page.getByRole("alert").filter({hasText:"Connection to the match was interrupted"}).waitFor()
  assert.equal(await page.getByText("Confirmed",{exact:true}).count(),0)
  assert.deepEqual(errors,[])
  console.log("PASS Chromium: local MCP game, offline play, signed replay and tamper rejection, raylib pointer and keyboard input, both game boards and palettes.")
} finally {
  await browser?.close()
  const stopped=once(server,"exit")
  server.kill()
  await stopped
  await rm(directory,{recursive:true,force:true})
}
