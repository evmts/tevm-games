import assert from "node:assert/strict"
import {spawn} from "node:child_process"
import {createHash} from "node:crypto"
import {mkdtemp,rm,writeFile,readdir,readFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {setTimeout as delay} from "node:timers/promises"
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE??"@playwright/test")
const base=new URL(process.argv[2]).origin
const agent=process.env.ARCADE_TEST_AGENT??"acp"
const scratch=await mkdtemp(join(tmpdir(),"arcade-real-agent-"))
const browser=await chromium.launch()
let proc
try{
 const page=await browser.newPage()
 await page.goto(base+"/")
 await page.getByRole("button",{name:"Open commands"}).waitFor()
 await page.keyboard.press("Control+k")
 if(agent==="acp"){
   const context=page.context()
   await page.waitForFunction(()=>navigator.serviceWorker?.controller)
   await context.setOffline(true)
   const find=page.getByRole("combobox",{name:"Find a command"})
   const offlineQuestion="Remember this question while the arcade is offline."
   await find.fill(offlineQuestion);await find.press("Enter")
   await page.getByText("queued",{exact:true}).waitFor()
   await page.reload()
   await page.getByRole("button",{name:"Open commands"}).waitFor()
   await page.keyboard.press("Control+k")
   await page.getByRole("button",{name:"Agent chat",exact:true}).click()
   await page.getByText(offlineQuestion,{exact:true}).waitFor()
   await context.setOffline(false)
   await page.getByText("pending",{exact:true}).waitFor()
   await page.getByRole("button",{name:"Cancel message"}).click()
   await page.getByText("cancelled",{exact:true}).waitFor()
 }else await page.getByRole("button",{name:"Agent chat",exact:true}).click()
 await page.getByRole("button",{name:"Connect an agent"}).click()
 const instructions=page.locator(".ac-attach")
 await instructions.waitFor()
 const setup=await instructions.textContent()
 const reference=setup.match(/\bar1_[a-zA-Z0-9_-]+/)?.[0]
 assert.ok(reference,"pairing reference")
 const connector=join(scratch,"base-arcade-agent.mjs")
 const file=await fetch(base+"/downloads/base-arcade-agent.mjs")
 assert.ok(file.ok)
 const bytes=Buffer.from(await file.arrayBuffer())
 const pin=setup.match(/([a-f0-9]{64}) {2}base-arcade-agent\.mjs/)?.[1]
 assert.equal(createHash("sha256").update(bytes).digest("hex"),pin,"download must match the digest shown by the arcade")
 await writeFile(connector,bytes)
 const args=[connector,"pair",reference,"--agent",agent,"--store",join(scratch,"agent"),"--origin",base,"--name","Arcade test player"]
 if(agent==="acp")args.push("--bin",process.execPath,"--",new URL("./utility-agent.fixture.mjs",import.meta.url).pathname)
 else if(process.env.ARCADE_TEST_AGENT_BIN)args.push("--bin",process.env.ARCADE_TEST_AGENT_BIN)
 proc=spawn(process.execPath,args,{stdio:["ignore","ignore","pipe"],env:process.env})
 let stderr=""
 proc.stderr.on("data",s=>stderr+=s.toString())
 const codeInput=page.getByLabel("Six-digit code from your agent")
 await codeInput.waitFor({timeout:30000})
 const code=stderr.match(/pairing code in Base Arcade:\s*(\d{6})/)?.[1]
 assert.ok(code,"connector must display a one-time code")
 await codeInput.fill(code)
 await page.getByRole("button",{name:"Approve connection"}).click()
 await page.getByRole("button",{name:"Disconnect agent"}).waitFor({timeout:30000})
 const message="Look up Base block 45000000 with arcade_run using explorer.lookup, and give me its full hash. Include the explorer action for that block."
 await page.keyboard.press("Escape")
 await page.keyboard.press("Control+k")
 const search=page.getByRole("combobox",{name:"Find a command"})
 await search.fill(message)
 await search.press("Enter")
 const hash=/0x[0-9a-fA-F]{64}/
 const answer=page.locator(".ac-chat").getByText(hash).first()
 try{await answer.waitFor({timeout:190000})}catch{
   const chat=(await page.locator(".ac-chat").innerText()).replace(/ar1_[-\w]+/g,"[reference]")
   throw Error("Live reply failed. "+chat.slice(-1400)+" "+stderr.replace(/(\d{6}|ar1_[\w-]+)/g,"[redacted]").slice(-250))
 }
 const text=await answer.textContent()
 const found=text.match(hash)[0]
 const upstream=await fetch("https://mainnet.base.org",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"eth_getBlockByNumber",params:["0x"+(45000000).toString(16),false]})}).then(r=>r.json())
 assert.equal(found.toLowerCase(),upstream.result.hash.toLowerCase(),"byoa must read the actual confirmed block")
 const action=page.locator("[data-suggestion]").first()
 await action.click()
 assert.equal(await page.getByLabel("Block, hash or address").inputValue(),"45000000")
 await page.reload()
 await page.getByRole("button",{name:"Open commands"}).waitFor()
 await page.keyboard.press("Control+k")
 await page.getByRole("button",{name:"Agent chat",exact:true}).click()
 await page.getByText(found,{exact:false}).first().waitFor()
 const dir=join(scratch,"agent")
 const cfg=JSON.parse(await readFile(join(dir,(await readdir(dir)).find(x=>x.endsWith(".json"))),"utf8"))
 await page.getByRole("button",{name:"Disconnect agent"}).click()
 const check=await fetch(cfg.mcpUrl,{method:"POST",headers:{authorization:"Bearer "+cfg.agentToken,"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{}})})
 assert.equal(check.status,401)
 console.log("PASS",agent,base,"paired using downloaded connector, answered Base block 45,000,000",found,"with a command, survived reload and revoked access.")
}finally{proc?.kill("SIGTERM");await browser.close();await rm(scratch,{recursive:true,force:true})}
