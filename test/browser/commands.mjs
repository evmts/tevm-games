import assert from "node:assert/strict"
import {readFile} from "node:fs/promises"
import {execFileSync} from "node:child_process"
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const base=new URL(process.argv[2]||"http://127.0.0.1:4594")
const browser=await chromium.launch()
try {
  const context=await browser.newContext({viewport:{width:1040,height:800}})
  const page=await context.newPage()
  const errors=[]
  page.on("pageerror",e=>errors.push(e.message))
  // This intentionally refusing provider detects an unsolicited account, signature or transaction request.
  await page.addInitScript(()=>{
    window.walletPrompts=[]
    window.ethereum={request:({method})=>{
      if(method==="eth_chainId")return Promise.resolve("0x2105")
      if(method==="eth_accounts")return Promise.resolve([])
      window.walletPrompts.push(method);return Promise.reject(new Error("Wallet prompts are forbidden in this regression."))
    }}
  })
  page.setDefaultTimeout(20000)
  const dialog=page.getByRole("dialog",{name:"Arcade commands"})
  const search=page.getByRole("combobox",{name:"Find a command"})
  const launch=page.getByRole("button",{name:"Open commands"})
  async function enter(text) {
    if(!(await dialog.isVisible())) {await page.keyboard.press("Control+k");await dialog.waitFor()}
    else {await dialog.getByRole("button",{name:"Commands",exact:true}).click()}
    await search.fill(text);await search.press("Enter")
  }
  await page.goto(base.href)
  await launch.waitFor()
  await launch.focus();await page.keyboard.press("Control+k")
  await search.waitFor();await page.waitForFunction(()=>document.activeElement?.id==="arcade-command-search")
  await search.fill("wallet");await search.press("ArrowDown")
  assert.equal(await search.getAttribute("aria-activedescendant"),"ac-option-1")
  await search.press("Escape")
  assert.equal(await launch.evaluate(x=>document.activeElement===x),true)
  await enter("/request 12.50 USDC")
  assert.equal(await dialog.getByLabel("USDC amount").inputValue(),"12.50")
  await enter("/explorer 45000000")
  assert.equal(await dialog.getByLabel("Block, hash or address").inputValue(),"45000000")
  await enter("/send 12.50 USDC to 0x1234567890123456789012345678901234567890")
  await dialog.getByRole("button",{name:"Review",exact:true}).click()
  await dialog.getByRole("link",{name:"Continue to review"}).click()
  await page.locator('[data-utility="send"]').waitFor()
  assert.equal(await page.getByLabel(/^Recipient/).inputValue(),"0x1234567890123456789012345678901234567890")
  assert.deepEqual(await page.evaluate(()=>window.walletPrompts),[])
  await enter("/play takeaway");await dialog.getByRole("button",{name:"Run",exact:true}).click()
  await page.getByRole("heading",{name:"Takeaway",exact:true}).first().waitFor()
  await enter("/move 2");await dialog.getByRole("button",{name:"Run",exact:true}).click()
  await dialog.getByRole("heading",{name:"Move applied"}).waitFor()
  assert.match(await dialog.innerText(),/Took 2/)
  await page.waitForFunction(()=>navigator.serviceWorker?.controller)
  await context.setOffline(true)
  await enter("/wallet");await dialog.getByRole("button",{name:"Run",exact:true}).click()
  await dialog.getByRole("heading",{name:"Wallet status"}).waitFor()
  await enter("/gas");await dialog.getByRole("button",{name:"Run",exact:true}).click()
  await dialog.getByRole("alert").filter({hasText:"offline"}).waitFor()
  await enter("/move 1");await dialog.getByRole("button",{name:"Run",exact:true}).click()
  await dialog.getByRole("heading",{name:"Move applied"}).waitFor()
  assert.match(await dialog.innerText(),/Took 1/)
  await context.setOffline(false)
  await dialog.getByRole("button",{name:"Close",exact:true}).click()
  await page.setViewportSize({width:375,height:750})
  await launch.click();await search.waitFor()
  const width=await dialog.evaluate(x=>x.getBoundingClientRect().width);assert.ok(width<=375&&width>200)
  await dialog.getByRole("button",{name:"Agent chat"}).click()
  await dialog.getByRole("textbox",{name:"Message your agent"}).waitFor()
  await page.keyboard.press("Escape")
  await page.evaluate(()=>window.dispatchEvent(new Event("arcade:commands")))
  await search.waitFor()
  // Seed a real content-addressed game as it would be cached after its first online load.
  // The client still verifies its hash and executes the checked-in Zig WASM through wasmi.
  const {lines}=JSON.parse(await readFile(new URL("../../generated/games.json",import.meta.url),"utf8"))
  const id=execFileSync("cast",["keccak",lines.runtime],{encoding:"utf8"}).trim()
  await page.evaluate(({id,runtime})=>localStorage.setItem("arcade.wasm.game."+id,JSON.stringify({id,runtime,name:"Cached Lines",description:"Local fixture"})),{id,runtime:lines.runtime})
  await context.setOffline(true)
  await page.goto(new URL("?game="+id,base).href)
  await page.getByRole("heading",{name:"Cached Lines",exact:true}).waitFor()
  await enter("/authored-move 0 0x00")
  await dialog.getByRole("button",{name:"Run",exact:true}).click()
  await dialog.getByRole("heading",{name:"Authored practice"}).waitFor()
  await dialog.getByRole("button",{name:"Close",exact:true}).click()
  await page.getByText("Local practice · 1 moves",{exact:true}).waitFor()
  assert.deepEqual(errors,[])
  console.log("Desktop and mobile commands, native event, slash forms, wallet gesture boundary, local moves, offline and focus passed.")
} finally {await browser.close()}
