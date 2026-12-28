import assert from "node:assert/strict"
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const base = new URL(process.argv[2])
assert.equal(base.hostname,"127.0.0.1")
const browser = await chromium.launch()
try {
  const page = await browser.newPage({serviceWorkers:"block"})
  page.setDefaultTimeout(10000)
  const errors = []
  page.on("pageerror",error=>errors.push(error.message))
  const turns = [{id:"prior",text:"Earlier question",reply:{text:"Previous answer"}}]
  let full = true
  const refresh = Promise.withResolvers()
  await page.route(base.origin + "/api/conversations/local**", async route=>{
    if (route.request().method()==="GET") {
      await refresh.promise
      return route.fulfill({json:{agent:null,pairing:null,turns}})
    }
    if (full) return route.fulfill({status:409,json:{error:"Conversation is full"}})
    const {id,text}=route.request().postDataJSON()
    if(!turns.some(t=>t.id===id)) turns.push({id,text,reply:{text:"Recovered"}})
    await route.fulfill({json:{}})
  })
  await page.goto(base.origin+"/")
  await page.evaluate(()=>localStorage.setItem("tevm.arcade.conversation.v1",JSON.stringify({id:"local",owner:"fixture"})))
  const open = async () => {
    await page.getByRole("button",{name:"Open commands"}).waitFor()
    await page.keyboard.press("Control+k")
    await page.getByRole("button",{name:"Agent chat",exact:true}).click()
  }
  const opening = page.waitForRequest(r=>r.method()==="GET" && r.url().endsWith("/api/conversations/local"))
  await open()
  await opening
  const dialog = page.getByRole("dialog",{name:"Arcade commands"})
  const message = text=>dialog.getByText(text,{exact:true})
  const composer = dialog.getByLabel("Message your agent")
  const send = dialog.getByRole("button",{name:"Send",exact:true})
  await composer.fill("Waiting question")
  await send.click()
  await send.click()
  await composer.fill("Next draft")
  refresh.resolve()
  await message("Previous answer").waitFor()
  await message("Conversation is full").waitFor()
  assert.equal(await composer.inputValue(),"Next draft")
  assert.equal(await message("Waiting question").count(),1)
  turns[0].reply.text="Updated answer"
  await page.reload()
  await open()
  await message("Updated answer").waitFor()
  await message("Waiting question").waitFor()
  await message("queued").waitFor()
  await message("Conversation is full").waitFor()
  full=false
  await dialog.getByRole("button",{name:"Try again"}).click()
  await message("Recovered").waitFor()
  assert.equal(await message("Conversation is full").count(),0)
  assert.equal(await message("Waiting question").count(),1)
  assert.equal(await message("answered").count(),2)
  await page.evaluate(()=>{
    const save = Storage.prototype.setItem
    Storage.prototype.setItem = function(key,value){
      if(key.endsWith(".pending.local")) throw Error("Draft queue unavailable")
      return save.call(this,key,value)
    }
  })
  await composer.fill("Retry this draft")
  await send.click()
  await message("Draft queue unavailable").waitFor()
  assert.equal(await composer.inputValue(),"Retry this draft")
  assert.deepEqual(errors,[])
  console.log("PASS Chromium: full conversation, refresh on reload and delivery after retry.")
} finally {
  await browser.close()
}
