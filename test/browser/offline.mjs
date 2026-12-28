import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { boardPixels as pixels, illustratedTakeaway, pickTakeaway } from "./view.mjs"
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
  runtime = await illustratedTakeaway(compileGame(join(fixture,"seven.zig")))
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
  const boardPixels = () => pixels(page)
  const frames = () => page.evaluate(()=>window.__frames)
  // Resolves after the page ran at least one of its own frame callbacks past `before`,
  // and the browser presented two further frames.
  const drawnSince = async before => {
    await page.waitForFunction(count=>window.__frames > count,before)
    await page.evaluate(()=>window.__nextFrames(2))
  }
  await page.goto(new URL("/#/games",url).href)
  await page.getByRole("heading",{name:"Explore games"}).waitFor()
  await page.getByRole("button",{name:/Theme: system/}).click()
  await page.getByRole("button",{name:/Theme: light/}).click()
  await page.getByRole("button",{name:/Theme: dark/}).waitFor()
  assert.equal(await page.locator("html").getAttribute("data-theme"),"dark")
  const card = page.locator("section.card").filter({has:page.getByRole("heading",{name:"Seven"})})
  await card.getByRole("link",{name:"Play"}).click()
  await page.getByRole("heading",{name:"Seven"}).waitFor()
  const illustratedOpening = await boardPixels()
  await pickTakeaway(page,null)
  await page.getByText("Local practice · 0 moves",{exact:true}).waitFor()
  assert.deepEqual(await boardPixels(),illustratedOpening,"A decorative pile token must leave the game untouched.")
  await pickTakeaway(page,2)
  await page.getByText("0x0501",{exact:true}).waitFor()
  const illustratedPlayed = await boardPixels()
  assert.notDeepEqual(illustratedPlayed,illustratedOpening,"Taking two pieces on the authored canvas must change its painted state.")
  await saveScreen("authored-practice")
  await page.evaluate(async()=>{ await navigator.serviceWorker.ready })
  await context.setOffline(true)
  await page.reload()
  await page.getByText("0x0501",{exact:true}).waitFor()
  assert.deepEqual(await boardPixels(),illustratedPlayed,"Offline reload must draw the same authored scene.")
  await page.getByRole("textbox").fill("0x03")
  await page.getByRole("button",{name:"Play as seat 1"}).click()
  await page.getByText("0x0200",{exact:true}).waitFor()
  const practiceUrl = page.url()
  const historyKey = "arcade.wasm.practice." + new URL(practiceUrl).searchParams.get("game")
  const historyRecord = () => page.evaluate(key => localStorage.getItem(key), historyKey)
  const restart = page.getByRole("button",{name:"Restart practice",exact:true})
  const checkOpening = async () => {
    assert.equal(page.url(), practiceUrl)
    await page.getByText("Local practice · 0 moves",{exact:true}).waitFor()
    await page.locator("main").getByText("0x0700",{exact:true}).waitFor()
    assert.equal(await page.getByRole("textbox").inputValue(),"0x")
    assert.equal(await historyRecord(),"[]")
    assert.deepEqual(await boardPixels(),illustratedOpening)
  }
  await page.getByRole("textbox").fill("0x02")
  await page.getByRole("button",{name:"Play as seat 0"}).click()
  await page.getByText("Seat 0 won",{exact:true}).waitFor()
  await page.reload()
  await page.getByText("Seat 0 won",{exact:true}).waitFor()
  await restart.click()
  await checkOpening()
  await page.reload()
  await checkOpening()
  await pickTakeaway(page,2)
  await page.getByText("0x0501",{exact:true}).waitFor()
  await page.keyboard.press("Control+k")
  const dialog = page.getByRole("dialog",{name:"Arcade commands"})
  const search = dialog.getByRole("combobox",{name:"Find a command"})
  await search.fill("/restart")
  await search.press("Enter")
  await dialog.getByRole("button",{name:"Review",exact:true}).click()
  await dialog.getByRole("heading",{name:"Authored practice"}).waitFor()
  await page.keyboard.press("Escape")
  await checkOpening()

  const step = {seat:0,data:"0x02"}
  const damaged = ["{", "", "null", "{}", "[null]", JSON.stringify(Array(1025).fill(step)),
    ...[[{seat:3,data:"0x02"}], [{seat:0,data:"0x0"}], [step,step],
      [step,{seat:1,data:"0x03"},step,{seat:1,data:"0x01"}]].map(value=>JSON.stringify(value))]
  await page.evaluate(key=>localStorage.setItem(key+".other","untouched"),historyKey)
  for (const raw of damaged) {
    await page.evaluate(([key,text])=>localStorage.setItem(key,text),[historyKey,raw])
    await page.reload()
    const warning = page.getByRole("alert").filter({hasText:"Saved moves could not be replayed"})
    await warning.waitFor()
    assert.equal(await historyRecord(),raw,"Keep the old moves until an explicit restart.")
    assert.equal(await page.getByRole("button",{name:/Play as seat/}).count(),0)
    await restart.click()
    await warning.waitFor({state:"detached"})
    await checkOpening()
    assert.equal(await page.evaluate(key=>localStorage.getItem(key+".other"),historyKey),"untouched")
  }
  await pickTakeaway(page,2)
  await page.getByText("0x0501",{exact:true}).waitFor()
  console.log("PASS Chromium: offline restart after a win, command restart and ten damaged history cases.")
  await page.getByRole("link",{name:"Explore games"}).click()
  let before = await frames()
  await page.locator(".game",{has:page.getByRole("heading",{name:"Lines"})}).getByRole("button",{name:"Practice"}).click()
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
