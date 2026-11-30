import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { qrForPayment } from "../../src/wallet/payment-qr.ts"

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const base = new URL(process.argv[2] || "http://127.0.0.1:4594")
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
const payee = "0x1234567890123456789012345678901234567890"
const amount = "12.345678"
const expectedUri = `ethereum:${usdc}@8453/transfer?address=${payee}&uint256=12345678`
const browser = await chromium.launch()
const scratch = await mkdtemp(join(tmpdir(), "arcade-browser-qr-"))
try {
  const context = await browser.newContext({viewport:{width:1280,height:900},deviceScaleFactor:2})
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {origin:base.origin})
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  const utility = id => page.locator(`[data-utility="${id}"]`)
  const rowValue = (scope, label) => scope.locator(".utility-row").filter({has: page.getByText(label,{exact:true})}).locator(".utility-row-value")
  async function openFromHome(id) {
    await page.getByRole("link", {name:"Base Arcade, home"}).click()
    await page.locator(`a[href="#/apps/${id}"]`).first().click()
    await utility(id).waitFor()
    return utility(id)
  }
  await page.goto(base.href)
  await page.getByRole("button", {name:"Continue on web"}).click()
  await page.locator('a[href="#/apps/request"]').first().click()
  const request = utility("request")
  await request.getByLabel("USDC amount", {exact:true}).fill(amount)
  await request.getByLabel(/^Pay to/).fill(payee)
  await request.getByRole("button", {name:"Create request"}).click()
  const walletLink = rowValue(request, "Wallet link (EIP-681)")
  await walletLink.waitFor()
  assert.equal(await walletLink.innerText(), expectedUri)
  const qr = request.getByRole("img", {name:"Scan this Base payment request"})
  assert.equal(await qr.getAttribute("src"), qrForPayment(expectedUri))
  if (process.platform === "darwin") {
    const screenshot = join(scratch, "request.png")
    await qr.screenshot({path:screenshot})
    const scan = `import Foundation\nimport Vision\nlet image = URL(fileURLWithPath: CommandLine.arguments[1])\nlet scan = VNDetectBarcodesRequest()\nscan.symbologies = [.qr]\ntry VNImageRequestHandler(url: image, options: [:]).perform([scan])\nprint(scan.results?.first?.payloadStringValue ?? "")`
    assert.equal(execFileSync("swift", ["-", screenshot], {input:scan,encoding:"utf8"}).trim(), expectedUri)
  }
  await request.getByRole("button", {name:"Copy Payment link"}).click()
  await page.waitForFunction(() => navigator.clipboard.readText().then(text => text.includes("#/apps/send?")))
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(copied, await rowValue(request, "Payment link").innerText())
  const share = new URL(copied)
  assert.equal(share.origin, base.origin)
  const [route, query] = share.hash.split("?")
  assert.equal(route, "#/apps/send")
  assert.deepEqual(Object.fromEntries(new URLSearchParams(query)), {asset:"usdc", to:payee, amount})
  await page.goto(copied)
  const send = utility("send")
  assert.equal(await send.getByLabel(/^Recipient/).inputValue(), payee)
  assert.equal(await send.getByLabel("Amount", {exact:true}).inputValue(), amount)
  assert.equal(await send.getByRole("button", {name:"USDC", exact:true}).getAttribute("aria-pressed"), "true")
  assert.equal(await send.locator(".utility-review").count(), 0)

  const gas = await openFromHome("gas")
  await gas.getByLabel(/^Gas amount/).fill("48000")
  await gas.getByRole("button", {name:"Read fees"}).click()
  await rowValue(gas, "Your transaction, 48000 gas").waitFor()
  assert.match(await rowValue(gas, "Block").innerText(), /^\d+$/)
  assert.match(await rowValue(gas, "Base fee").innerText(), /[\d.]+ gwei/)
  assert.match(await rowValue(gas, "Your transaction, 48000 gas").innerText(), /[\d.]+ ETH/)

  const tokens = await openFromHome("tokens")
  await tokens.getByRole("button", {name:"Look up"}).click()
  const verified = tokens.getByRole("button", {name:/USDC · verified/})
  await verified.click()
  assert.equal((await tokens.getByLabel(/^Token address/).inputValue()).toLowerCase(), usdc.toLowerCase())
  if (!await rowValue(tokens, "Symbol").isVisible()) await tokens.getByRole("button", {name:"Look up"}).click()
  await rowValue(tokens, "Symbol").waitFor()
  assert.equal(await rowValue(tokens, "Symbol").innerText(), "USDC")
  assert.equal(await rowValue(tokens, "Decimals").innerText(), "6")
  assert.equal((await rowValue(tokens, "Contract").innerText()).toLowerCase(), usdc.toLowerCase())
  assert.deepEqual(errors, [])
  console.log("Passed USDC payment QR, clipboard sharing, prefilled Send, custom gas estimate and verified token lookup.")
} finally {
  await browser.close()
  await rm(scratch, {recursive:true,force:true})
}
