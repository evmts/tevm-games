import assert from "node:assert/strict"
import {mkdir} from "node:fs/promises"
import {join} from "node:path"
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const base=new URL(process.argv[2] || "http://127.0.0.1:4376")
const capture=process.env.ARCADE_SCREENSHOT_DIR
const save=async(page,name)=>{if(capture){await mkdir(capture,{recursive:true});await page.screenshot({path:join(capture,name+".png")})}}
const browser=await chromium.launch()
try {
 const context=await browser.newContext({viewport:{width:1280,height:850},colorScheme:"light",reducedMotion:"reduce"})
 const page=await context.newPage()
 const faults=[]
 page.on("pageerror",error=>faults.push(error.message))
 // The test adapter can only read a public account. Any broadcast or signing request fails the test.
 await page.addInitScript(()=>{
   const accounts=["0x0000000000000000000000000000000000000001","0x0000000000000000000000000000000000000002"]
   window.walletCalls=[]
   for (const [index,name] of ["First wallet","Second wallet"].entries()) {
     const provider={async request({method}) {
       window.walletCalls.push([name,method])
       if(method==="eth_accounts"||method==="eth_requestAccounts")return [accounts[index]]
       if(method==="eth_chainId")return "0x2105"
       if(method==="eth_getBalance")return "0xde0b6b3a7640000"
       if(method==="eth_call")return "0x"+"0000000000000000000000000000000000000000000000000000000000989680"
       throw Error("Unexpected wallet method "+method)
     }}
     const detail={info:{uuid:"test-wallet-"+index,rdns:"test.wallet"+index,name},provider}
     window.addEventListener("eip6963:requestProvider",()=>window.dispatchEvent(new CustomEvent("eip6963:announceProvider",{detail})))
   }
 })
 await page.goto(base.href)
 const proceed=page.getByRole("button",{name:"Continue on web"})
 await proceed.waitFor()
 assert.equal(await page.getByRole("link",{name:"Download for Mac"}).count(),1)
 assert.equal((await page.evaluate(()=>window.walletCalls)).length,0)
 await save(page,"welcome")
 await proceed.click()
 await page.locator(".hm-app-name").first().waitFor()
 assert.equal(await page.locator(".hm-app-name").count(),22)
 assert.equal(await page.locator(".hm-app-name").filter({hasText:/^Explorer$/}).count(),1)
 await page.getByRole("button",{name:"Connect Second wallet"}).click()
 await page.getByText("0x0000000000000000000000000000000000000002",{exact:true}).first().waitFor()
 await page.getByText("10 USDC",{exact:true}).waitFor()
 const calls=await page.evaluate(()=>window.walletCalls)
 assert.ok(calls.every(x=>x[0]==="Second wallet"))
 assert.equal(calls.filter(x=>x[1]==="eth_requestAccounts").length,1)
 await save(page,"wallet")
 const search=page.getByRole("searchbox",{name:"Search apps"})
 await search.fill("Basenames")
 await page.waitForFunction(()=>document.querySelectorAll(".hm-app-name").length===1)
 await search.fill("")
 const hrefs=await page.locator(".hm-app-name").evaluateAll(items=>items.map(item=>item.closest("a").getAttribute("href")))
 assert.equal(new Set(hrefs).size,22)
 for(const href of hrefs.filter(h=>h.startsWith("#/apps/"))){
   await page.goto(new URL(href,base).href)
   const outlet=page.locator("#hm-outlet")
   await outlet.locator("input,button,select,a,form").first().waitFor()
   assert.ok((await outlet.innerText()).length>8,href)
 }
 await page.goto(new URL("#/explorer/45000000",base).href)
 await page.getByText(/45,000,000/).first().waitFor({timeout:25000})
 await save(page,"explorer")
 await page.goto(new URL("#/games/takeaway",base).href)
 await page.locator('[data-move="2"]').waitFor()
 await page.locator('[data-move="2"]').click()
 await page.getByText("Took 2",{exact:true}).waitFor()
 assert.deepEqual(faults,[])
 await context.close()
 const mobile=await browser.newContext({viewport:{width:390,height:844},isMobile:true,colorScheme:"dark",reducedMotion:"reduce"})
 const phone=await mobile.newPage()
 await phone.goto(base.href)
 await phone.getByRole("button",{name:"Continue on web"}).click()
 await phone.locator(".hm-app-name").first().waitFor()
 assert.ok(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 await save(phone,"mobile")
 await mobile.close()
 console.log("Passed first run, 22 unique entries, explicit wallet choice, ETH/USDC balances, all utility routes, live Base explorer, a played move and mobile layout.")
} finally {await browser.close()}
