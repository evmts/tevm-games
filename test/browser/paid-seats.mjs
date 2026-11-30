import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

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
  await page.exposeFunction("localWallet",async ({method,params})=>{
    requests.push(method)
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [account]
    const value = await call(method,params)
    if (method === "eth_sendTransaction" && mining.enabled) await call("anvil_mine",["0x6"])
    return value
  })
  await page.addInitScript(()=>{ window.ethereum = {request:request=>window.localWallet(request)} })
  const button = (name,scope=page)=>scope.getByRole("button",{name,exact:true})
  return {page,button,requests,failures,mining}
}

export async function verifyPaidSeats({config,call,account}) {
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
    await page.goto(url)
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
  } finally {
    await browser.close()
    await server.close()
    await rm(data,{recursive:true,force:true})
  }
}

export async function verifyAuthoredMatch({config,call,accounts,game,authorData,relay}) {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
  const peerData = await mkdtemp(join(tmpdir(),"arcade-peer-browser-"))
  const authorHost = await serve(config,authorData,relay)
  const peerHost = await serve(config,peerData,relay)
  const browser = await chromium.launch()
  try {
    const players = await Promise.all(accounts.map(account=>walletPage(browser,account,call)))
    const [author,peer] = players
    const openGame = async (wallet,host) => {
      await wallet.page.goto(host.url)
      await wallet.page.locator('a[href="/?game='+game+'"]').click()
      await wallet.page.getByText("0x000000000000000000",{exact:true}).waitFor()
    }
    await openGame(author,authorHost)
    await openGame(peer,peerHost)
    assert.equal(await author.page.getByRole("heading",{name:"Lines variant",exact:true}).count(),1)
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
    const moves = [0,3,1,4,2]
    const cells = new Uint8Array(9)
    for (const [index,move] of moves.entries()) {
      const seat = index%2
      const wallet = players[seat]
      await wallet.page.getByLabel("Live move bytes (hex)").fill("0x0"+move)
      await wallet.button("Sign and submit as seat "+seat).click()
      cells[move] = seat+1
      const expected = "0x"+Buffer.from(cells).toString("hex")
      for (const participant of players) {
        await participant.page.locator("[data-live-state]").filter({hasText:expected}).waitFor()
      }
      if (index === 1) {
        await peer.page.context().setOffline(true)
        await peer.page.reload()
        await peer.page.getByText("Offline · signed moves replayed on this device.",{exact:true}).waitFor()
        await peer.page.locator("[data-live-state]").filter({hasText:expected}).waitFor()
        assert.equal(await peer.page.getByRole("button",{name:/Sign and submit|Confirm and pay/}).count(),0)
        await peer.page.context().setOffline(false)
        await peer.page.reload()
        await peer.page.getByLabel("Live move bytes (hex)").waitFor()
      }
    }
    assert.equal(author.requests.filter(method=>method==="eth_signTypedData_v4").length,3)
    assert.equal(peer.requests.filter(method=>method==="eth_signTypedData_v4").length,2)
    await peer.page.goto(peerHost.url)
    await peer.button("Play").click()
    await peer.button("Find my tables").click()
    await peer.page.getByRole("link",{name:"Resume",exact:true}).click()
    await peer.page.locator("[data-live-state]").filter({hasText:"0x010101020200000000"}).waitFor()
    await peer.page.context().setOffline(true)
    await peer.page.reload()
    await peer.page.getByText("Offline · signed moves replayed on this device.",{exact:true}).waitFor()
    await peer.page.locator("[data-live-state]").filter({hasText:"0x010101020200000000"}).waitFor()
    await peer.page.getByText("5 signed moves",{exact:true}).waitFor()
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
