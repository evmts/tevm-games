import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { boardPixels, illustratedTakeaway, pickTakeaway } from "./view.mjs"
import { openHost } from "../../agent/host.mjs"

async function serve(config, directory, relay) {
  const env = {...process.env,ARCADE_DATA_DIR:directory,ARCADE_PORT:"0",ARCADE_PUBLIC_NETWORK:JSON.stringify(config)}
  if (relay) env.ARCADE_RELAY_URL = relay
  else delete env.ARCADE_RELAY_URL
  const server = spawn(process.execPath,["--import=vibelang/register","agent/serve.mjs"],{
    cwd:new URL("../../",import.meta.url),env,stdio:["ignore","pipe","inherit"]
  })
  const ended = once(server,"exit")
  const url = await new Promise((resolve,reject)=>{
    server.once("exit",()=>reject(new Error("Local arcade stopped")))
    server.stdout.on("data", chunk=>{
      const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)
      if (match) resolve(match[0])
    })
  })
  return {url,async close() {server.kill();await ended}}
}

// The wallet forwards transactions and signatures to an unlocked local Anvil account.
// Controlled mining lets a test reload between broadcast and safeness.
async function walletPage(browser,account,call) {
  const page = await browser.newPage()
  page.setDefaultTimeout(12000)
  const failures = []
  page.on("requestfailed",req=>failures.push([req.method(),new URL(req.url()).origin,req.failure()?.errorText]))
  page.on("console",msg=>{if(msg.type()==="error") failures.push(msg.text().slice(0,220))})
  const requests = []
  const mining = {enabled:true}
  /** Runs while the wallet shows a move. */
  const signing = {before:async()=>{}}
  await page.exposeFunction("localWallet",async ({method,params})=>{
    requests.push(method)
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [account]
    if (method === "eth_signTypedData_v4") await signing.before()
    const value = await call(method,params)
    if (method === "eth_sendTransaction" && mining.enabled) await call("anvil_mine",["0x6"])
    return value
  })
  await page.addInitScript(()=>{ window.ethereum = {request:request=>window.localWallet(request)} })
  const button = (name,scope=page)=>scope.getByRole("button",{name,exact:true})
  return {page,button,requests,failures,mining,signing}
}

export async function verifyPaidSeats({config,call,account,peerAccount}) {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
  const data = await mkdtemp(join(tmpdir(),"arcade-seat-browser-"))
  const server = await serve(config,data)
  const browser = await chromium.launch()
  try {
    const {page,button,requests,failures,mining} = await walletPage(browser,account,call)
    const {url} = server
    mining.enabled = false
    const create = async name=>{
      await button("Explore").click()
      const card = page.locator("section.card").filter({has:page.getByRole("heading",{name,exact:true})})
      await button("Open trusted table",card).click()
      const payment = page.getByRole("button",{name:/Confirm and pay/})
      await payment.or(page.locator(".confirm [role=alert]")).waitFor()
      const error = page.locator(".confirm [role=alert]")
      if (await error.count()) throw new Error((await error.innerText())+" "+JSON.stringify(failures))
      await payment.click()
    }
    await page.goto(new URL("/#/games",url).href)
    await create("Lines")
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem("arcade.pending-charges.v1") || "[]").length === 1)
    const prompts = requests.filter(m=>m==="eth_requestAccounts").length
    await page.reload()
    await page.getByText(/^Pending on Base/).waitFor()
    assert.equal(requests.filter(m=>m==="eth_requestAccounts").length,prompts)
    assert.equal(requests.filter(m=>m==="eth_sendTransaction").length,1)
    await call("anvil_mine",["0x6"])
    mining.enabled = true
    await button("Find my tables").click()
    await button("Resume").click()
    await page.getByText("Live, seat 0",{exact:true}).waitFor()
    await button("Leave table").click()
    await button("Resume").waitFor()
    await create("Takeaway")
    await page.getByText("Live, seat 0",{exact:true}).waitFor()
    await button("Leave table").click()
    await button("Resume").nth(1).waitFor()
    assert.equal(await button("Resume").count(),2)
    // Start a fresh device with no retained seats; find both through the wallet.
    await page.evaluate(()=>localStorage.clear())
    await page.reload()
    await button("Play").click()
    await button("Find my tables").click()
    await button("Refund seat").first().waitFor()
    assert.equal(await button("Resume").count(),2)
    const sent = requests.filter(m=>m==="eth_sendTransaction").length
    await button("Refund seat").first().click()
    await page.getByText("Refund credited on Base.",{exact:true}).waitFor()
    assert.equal(await button("Resume").count(),1)
    await page.getByRole("button",{name:/^Withdraw /}).click()
    await page.getByText("Credit withdrawn.",{exact:true}).waitFor()
    assert.equal(requests.filter(m=>m==="eth_sendTransaction").length,sent+2)

    // Only the click confirming the reviewed move may reach the live seat's signer.
    await create("Lines")
    await page.getByText("Live, seat 0",{exact:true}).waitFor()
    const peer=await walletPage(browser,peerAccount,call)
    await peer.page.goto(new URL("/#/games",url).href)
    const match=await page.evaluate(()=>JSON.parse(localStorage.getItem("arcade.seat")).matchId)
    await peer.page.getByRole("button",{name:/^Join Lines table/}).first().waitFor()
    await peer.page.keyboard.press("Control+k")
    const choices=peer.page.getByRole("dialog",{name:"Arcade commands"}),lookup=choices.getByRole("combobox")
    await lookup.fill("/join "+match);await lookup.press("Enter")
    await choices.getByRole("button",{name:"Review",exact:true}).click()
    await peer.page.getByRole("button",{name:/Confirm and pay/}).click()
    await peer.page.getByText("Live, seat 1",{exact:true}).waitFor()
    await page.locator("[data-move='0']").waitFor()
    const signed=()=>requests.filter(m=>m==="eth_signTypedData_v4").length
    const before=signed()
    await page.keyboard.press("Control+k")
    const dialog=page.getByRole("dialog",{name:"Arcade commands"})
    const search=dialog.getByRole("combobox",{name:"Find a command"})
    await search.fill("/move 0");await search.press("Enter")
    await dialog.getByRole("button",{name:"Run",exact:true}).click()
    const sign=dialog.getByRole("button",{name:"Sign move 0"})
    await sign.waitFor()
    assert.equal(signed(),before)
    await sign.click()
    await dialog.getByRole("heading",{name:"Live move",exact:true}).waitFor()
    assert.equal(signed(),before+1)
    await peer.page.locator("[data-move='1']").waitFor()
  } finally {
    await browser.close()
    await server.close()
    await rm(data,{recursive:true,force:true})
  }
}

// Publish from the author's local catalogue. The peer has a separate catalogue.
// The seed lobby makes the content-addressed game discoverable on the local chain.
async function publishIllustrated({call,account,authorData}) {
  const host = await openHost(authorData)
  try {
    const {takeaway} = JSON.parse(await readFile(new URL("../../generated/games.json",import.meta.url)))
    const game = await host.call("games/create",{
      name:"Illustrated Takeaway",description:"Take one to three pieces.",runtime:await illustratedTakeaway(takeaway.runtime)
    })
    const send = async tx=>{
      const hash = await call("eth_sendTransaction",[{...tx,from:account,gas:"0xf00000"}])
      await call("anvil_mine",["0x6"])
      const receipt = await call("eth_getTransactionReceipt",[hash])
      assert.equal(receipt.status,"0x1")
      return receipt
    }
    const deployment = await host.call("game/deployment",{game})
    const {contractAddress} = await send({data:deployment.data})
    const lobby = await host.call("match/create",{game,rules:contractAddress,proof:0})
    await send({data:lobby.data,to:lobby.to,value:lobby.value})
    return game
  } finally { await host.close() }
}

export async function verifyAuthoredMatch({config,call,accounts,authorData,relay}) {
  const game = await publishIllustrated({call,account:accounts[0],authorData})
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
  const peerData = await mkdtemp(join(tmpdir(),"arcade-peer-browser-"))
  const authorHost = await serve(config,authorData,relay)
  const peerHost = await serve(config,peerData,relay)
  const browser = await chromium.launch()
  try {
    const players = await Promise.all(accounts.map(account=>walletPage(browser,account,call)))
    const [author,peer] = players
    const openGame = async (wallet,host) => {
      await wallet.page.goto(new URL("/#/games",host.url).href)
      await wallet.page.locator('a[href="/?game='+game+'"]').click()
      await wallet.page.getByText("0x0d00",{exact:true}).waitFor()
    }
    await openGame(author,authorHost)
    await openGame(peer,peerHost)
    assert.equal(await author.page.getByRole("heading",{name:"Illustrated Takeaway",exact:true}).count(),1)
    assert.equal(await peer.page.getByRole("heading",{name:"Game "+game.slice(2,10),exact:true}).count(),1)
    assert.equal(players.some(wallet=>wallet.requests.includes("eth_requestAccounts")),false)
    const pay = async wallet => {
      const region = wallet.page.getByRole("region",{name:"Confirm fee",exact:true})
      await region.getByText(/5 wei/).waitFor()
      assert.equal(wallet.requests.includes("eth_sendTransaction"),false)
      await region.getByRole("button",{name:/^Confirm and pay/}).click()
      await wallet.page.getByRole("region",{name:"Live table",exact:true}).waitFor()
      assert.equal(wallet.requests.filter(method=>method==="eth_sendTransaction").length,1)
    }
    await author.button("Connect wallet").click()
    await author.button("Open ZK table").click()
    await author.page.getByRole("alert").filter({hasText:"ZK is unavailable"}).waitFor()
    assert.equal(author.requests.includes("eth_sendTransaction"),false)
    await author.button("Open trusted table").click()
    await pay(author)
    const tableTitle = await author.page.getByRole("region",{name:"Live table",exact:true}).getByRole("heading").first().innerText()
    await peer.button("Connect wallet").click()
    await peer.button("Join "+tableTitle).click()
    await pay(peer)
    // Two devices run the same published rules and alternate real typed-data signatures.
    const live = wallet => wallet.page.getByRole("region",{name:"Live table",exact:true})
    const moves = [3,3,3,3,1]
    let remaining = 13
    let lastScreen
    await author.page.locator("[data-live-state]").filter({hasText:"0x0d00"}).waitFor()
    const openingScreen = await boardPixels(author.page,live(author))
    await pickTakeaway(live(author),null)
    assert.deepEqual(await boardPixels(author.page,live(author)),openingScreen)
    assert.equal(author.requests.includes("eth_signTypedData_v4"),false)
    // The board answers the click before the wallet does. A declined move leaves it again.
    const sceneOf = scope => scope.locator('[data-stage="authored"]').getAttribute("data-scene")
    // The page also draws a practice board, so look inside the live table only.
    const redrawn = (scope,scene) => scope.locator(`[data-stage="authored"]:not([data-scene="${scene}"])`).waitFor({state:"attached"})
    const capture = async (page,name) => {
      if (!process.env.ARCADE_SCREENSHOT_DIR) return
      await mkdir(process.env.ARCADE_SCREENSHOT_DIR,{recursive:true})
      await page.getByRole("region",{name:"Live table",exact:true}).screenshot({path:join(process.env.ARCADE_SCREENSHOT_DIR,name+".png")})
    }
    const openingScene = await sceneOf(live(author))
    const shown = Promise.withResolvers(), answer = Promise.withResolvers()
    author.signing.before = async () => { shown.resolve(); await answer.promise }
    await pickTakeaway(live(author),3)
    await author.page.getByText("Confirm the move in your wallet.",{exact:true}).waitFor()
    await redrawn(live(author),openingScene)
    await shown.promise
    assert.notDeepEqual(await boardPixels(author.page,live(author)),openingScreen,"The move is drawn while the wallet is open.")
    assert.equal(await author.page.locator("[data-live-state]").innerText(),"0x0d00")
    await capture(author.page,"authored-wallet-open")
    // Leaving does not close the wallet, so no table may ask for another move until it answers.
    await author.button("Leave table",live(author)).click()
    await author.button("Resume "+tableTitle).click()
    await author.page.locator("[data-live-state]").filter({hasText:"0x0d00"}).waitFor()
    assert.equal(await author.button("Waiting for the wallet",live(author)).isDisabled(),true)
    answer.reject(new Error("The player declined."))
    await live(author).getByRole("alert").waitFor()
    assert.equal(await sceneOf(live(author)),openingScene)
    assert.deepEqual(await boardPixels(author.page,live(author)),openingScreen)
    // A wallet that never answers does not hold the table. A signature that arrives afterwards is not used.
    const opened = Promise.withResolvers(), late = Promise.withResolvers(), signed = Promise.withResolvers()
    author.signing.before = async () => { opened.resolve(); await late.promise; signed.resolve() }
    await pickTakeaway(live(author),3)
    await opened.promise
    await redrawn(live(author),openingScene)
    await capture(author.page,"authored-take-back")
    await author.button("Take back the move",live(author)).click()
    await live(author).getByRole("alert").filter({hasText:"You took the move back."}).waitFor()
    assert.equal(await sceneOf(live(author)),openingScene)
    assert.equal(await author.button("Sign and submit as seat 0",live(author)).isEnabled(),true)
    const sent = []
    const watchSends = request => { if (request.method() === "POST" && request.url().endsWith("/events")) sent.push(request.url()) }
    author.page.on("request",watchSends)
    late.resolve()
    await signed.promise
    // Two reads of the table: a saved move would have been sent by now.
    for (let read = 0; read < 2; read++) await author.page.waitForResponse(response => /\/matches\/[^/]+(\/events)?$/.test(new URL(response.url()).pathname))
    author.page.off("request",watchSends)
    assert.deepEqual(sent,[])
    assert.equal(await author.page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith("arcade.signed."))),false)
    author.signing.before = async () => {}
    // The hub refuses a move. The reason survives leaving the table, because it is given only once.
    const refusal = "Your move was not used: 0x03. The game hub refused the move (422)."
    await author.page.route("**/api/matches/*/events",route=>route.fulfill({status:422,json:{code:"move",message:"Move rejected."}}))
    await pickTakeaway(live(author),3)
    await live(author).getByRole("alert").filter({hasText:refusal}).waitFor()
    await author.page.unroute("**/api/matches/*/events")
    await author.button("Leave table",live(author)).click()
    await author.button("Resume "+tableTitle).click()
    await live(author).getByRole("alert").filter({hasText:refusal}).waitFor()
    // A peer who holds the wrong seat sees this control as presentation only.
    await pickTakeaway(live(peer),3)
    assert.equal(peer.requests.includes("eth_signTypedData_v4"),false)
    for (const [index,move] of moves.entries()) {
      const seat = index%2
      const wallet = players[seat]
      const countBefore = wallet.requests.filter(method=>method==="eth_signTypedData_v4").length
      if (index === 1) {
        // The signed move never reaches the hub, and the player reloads without a connection.
        await wallet.page.route("**/api/matches/*/events",route=>route.abort())
        const scene = await sceneOf(live(wallet))
        await pickTakeaway(live(wallet),move)
        await wallet.page.getByText("Your move 0x03 is signed and saved. Sending it again.",{exact:true}).waitFor()
        await redrawn(live(wallet),scene)
        const waitingScene = await sceneOf(live(wallet)), waitingBoard = await boardPixels(wallet.page,live(wallet))
        await wallet.page.getByText("1 signed move, 1 waiting",{exact:true}).waitFor()
        await capture(wallet.page,"authored-waiting")
        await wallet.page.context().setOffline(true)
        await wallet.page.reload()
        await wallet.page.getByText("Offline · your signed move 0x03 is saved here. It is sent when the connection returns.",{exact:true}).waitFor()
        await live(wallet).getByText("Seat 1",{exact:true}).waitFor()
        assert.equal(await live(wallet).locator("[data-authored-pick]").count(),0,"The opponent's moves are not offered.")
        assert.equal(await sceneOf(live(wallet)),waitingScene)
        assert.deepEqual(await boardPixels(wallet.page,live(wallet)),waitingBoard,"An offline reload draws the waiting move.")
        await capture(wallet.page,"authored-offline")
        await wallet.page.context().setOffline(false)
        await wallet.page.unroute("**/api/matches/*/events")
        // Nobody presses anything: the open page finds the connection and sends the move.
      } else if (index === 4) {
        // The player leaves the table and approves the move after that. It still counts.
        const shown = Promise.withResolvers(), answer = Promise.withResolvers()
        wallet.signing.before = async () => { shown.resolve(); await answer.promise }
        await pickTakeaway(live(wallet),move)
        await shown.promise
        await wallet.button("Leave table",live(wallet)).click()
        await wallet.button("Refresh tables").click()
        await wallet.page.getByRole("button",{name:"Resume "+tableTitle,exact:true}).and(wallet.page.locator(":enabled")).waitFor()
        answer.resolve()
        await players[1-seat].page.locator("[data-live-state]").filter({hasText:"0x0001"}).waitFor()
        await wallet.button("Resume "+tableTitle).click()
        wallet.signing.before = async () => {}
      } else if (index === 2) {
        // A poll reads the hub, then the move is recorded, then the poll ends. The connection drops at once.
        const held = Promise.withResolvers(), release = Promise.withResolvers()
        const log = "**/api/matches/*"
        let reads = 0, dropped = false
        await wallet.page.route(log,async route=>{
          if (dropped) return route.abort()
          if (reads++) return route.continue()
          const old = await route.fetch()
          held.resolve()
          await release.promise
          await route.fulfill({response:old})
          dropped = true
        })
        await held.promise
        await pickTakeaway(live(wallet),move)
        await wallet.page.getByText("3 signed moves",{exact:true}).waitFor()
        release.resolve()
        await wallet.page.getByText("Offline · signed moves replayed on this device.",{exact:true}).waitFor()
        await wallet.page.getByText("3 signed moves",{exact:true}).waitFor({timeout:2000})
        await wallet.page.unroute(log)
        // The hub comes back from an old copy without the last move. The page keeps the longer history.
        await wallet.page.route(log,async route=>{
          const answer = await route.fetch(), full = await answer.json()
          await route.fulfill({response:answer,json:{...full,events:full.events.slice(0,-1)}})
        })
        await wallet.page.getByText(/^The game hub is missing moves/).waitFor()
        await wallet.page.getByText("3 signed moves",{exact:true}).waitFor({timeout:2000})
        assert.equal(await wallet.page.getByRole("button",{name:/Sign and submit/}).count(),0)
        await wallet.page.unroute(log)
      } else if (index === 3) {
        // Base stops answering after the wallet signed. The page says that the move is safe.
        const base = config.rpc + "**"
        wallet.signing.before = async () => { await wallet.page.route(base,route=>route.abort()) }
        await pickTakeaway(live(wallet),move)
        await wallet.page.getByText("Offline · your signed move 0x03 is saved here. It is sent when the connection returns.",{exact:true}).waitFor()
        assert.equal(await live(wallet).getByRole("alert").count(),0)
        wallet.signing.before = async () => {}
        await wallet.page.unroute(base)
      } else {
        // The hub records the move, but its answer is slow. The page's own reading of the log finds the move first.
        const release = Promise.withResolvers()
        await wallet.page.route("**/api/matches/*/events",async route=>{
          const answer = await route.fetch()
          await release.promise
          await route.fulfill({response:answer}).catch(()=>{})
        })
        await pickTakeaway(live(wallet),move)
        await players[1-seat].page.locator("[data-live-state]").filter({hasText:"0x0a01"}).waitFor()
        await wallet.page.waitForFunction(()=>!Object.keys(localStorage).some(key=>key.startsWith("arcade.signed.")))
        await wallet.button("Take back the move",live(wallet)).click()
        await wallet.button("Take back the move",live(wallet)).waitFor({state:"detached"})
        assert.equal(await live(wallet).getByRole("alert").count(),0,"A recorded move is not reported as taken back.")
        release.resolve()
        await wallet.page.unroute("**/api/matches/*/events")
      }
      remaining -= move
      const expected = "0x"+Buffer.from([remaining,1-seat]).toString("hex")
      for (const participant of players) {
        await participant.page.locator("[data-live-state]").filter({hasText:expected}).waitFor()
      }
      assert.equal(wallet.requests.filter(method=>method==="eth_signTypedData_v4").length,countBefore+1)
      const changed = await boardPixels(author.page,live(author),remaining===0 ? 1 : 3)
      assert.notDeepEqual(changed,lastScreen || openingScreen,"A signed pointer move must redraw the authored raylib board.")
      lastScreen = changed
      if (index < 2) {
        const midGame = await boardPixels(peer.page,live(peer))
        await peer.page.context().setOffline(true)
        await peer.page.reload()
        await peer.page.getByText("Offline · signed moves replayed on this device.",{exact:true}).waitFor()
        await peer.page.locator("[data-live-state]").filter({hasText:expected}).waitFor()
        const restoredBoard = await boardPixels(peer.page,live(peer))
        if (process.env.ARCADE_SCREENSHOT_DIR) {
          await mkdir(process.env.ARCADE_SCREENSHOT_DIR,{recursive:true})
          await writeFile(join(process.env.ARCADE_SCREENSHOT_DIR,`live-${index+1}-online.png`),midGame)
          await writeFile(join(process.env.ARCADE_SCREENSHOT_DIR,`live-${index+1}-offline.png`),restoredBoard)
        }
        assert.ok(restoredBoard.equals(midGame),"Offline replay must draw the same mid-game board.")
        const signedCount = peer.requests.filter(method=>method==="eth_signTypedData_v4").length
        // Check both the peer's turn and the other seat's turn while offline.
        await pickTakeaway(live(peer),3)
        assert.equal(peer.requests.filter(method=>method==="eth_signTypedData_v4").length,signedCount)
        assert.equal(await peer.page.getByRole("button",{name:/Sign and submit|Confirm and pay/}).count(),0)
        await peer.page.context().setOffline(false)
        await peer.page.reload()
        await peer.page.getByLabel("Live move bytes (hex)").waitFor()
      }
    }
    assert.equal(author.requests.filter(method=>method==="eth_signTypedData_v4").length,6,"three moves, one declined, one taken back and one refused")
    assert.equal(peer.requests.filter(method=>method==="eth_signTypedData_v4").length,2)
    await peer.page.goto(new URL("/#/games",peerHost.url).href)
    await peer.button("Play").click()
    await peer.button("Find my tables").click()
    await peer.page.getByRole("link",{name:"Resume",exact:true}).click()
    await peer.page.locator("[data-live-state]").filter({hasText:"0x0001"}).waitFor()
    const finishedBoard = await boardPixels(peer.page,live(peer),1)
    await peer.page.context().setOffline(true)
    await peer.page.reload()
    await peer.page.getByText("Offline · signed moves replayed on this device.",{exact:true}).waitFor()
    await peer.page.locator("[data-live-state]").filter({hasText:"0x0001"}).waitFor()
    await peer.page.getByText("5 signed moves",{exact:true}).waitFor()
    assert.deepEqual(await boardPixels(peer.page,live(peer),1),finishedBoard,"Offline terminal replay draws the same pixels.")
    const journal = await peer.page.evaluate(()=>{
      const key = Object.keys(localStorage).find(key=>key.startsWith("arcade.authored.journal.v1."))
      return {key,raw:localStorage.getItem(key)}
    })
    for (const damage of ["move","module","truncation"]) {
      await peer.page.evaluate(({journal,damage})=>{
        const record = JSON.parse(journal.raw)
        if (damage === "move") record.archive.events[0].moveData = "0x08"
        if (damage === "module") record.runtime = record.runtime + "00020179"
        if (damage === "truncation") record.archive.events.pop()
        localStorage.setItem(journal.key, JSON.stringify(record))
      },{journal,damage})
      await peer.page.reload()
      await peer.page.getByRole("alert").filter({hasText:"Saved signed moves failed verification."}).waitFor()
      assert.equal(await peer.page.locator("[data-live-state]").count(),0)
      assert.equal(await peer.page.getByRole("button",{name:/Sign and submit|Confirm and pay/}).count(),0)
    }
    assert.equal(peer.requests.filter(method=>method==="eth_signTypedData_v4").length,2)
  } finally {
    await browser.close()
    await authorHost.close()
    await peerHost.close()
    await rm(peerData,{recursive:true,force:true})
  }
}
