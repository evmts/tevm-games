import assert from "node:assert/strict"

const url = new URL(process.argv[2])
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const browser = await chromium.launch({headless:true})
try {
  const context = await browser.newContext({colorScheme:"light", reducedMotion:"reduce"})
  const page = await context.newPage()
  await page.goto(url.href)
  await page.getByRole("heading", {name:"Explore games"}).waitFor()
  const network = await context.request.get(new URL("api/network",url).href)
  assert.equal(network.status(),503,"the free preview must keep paid lobbies offline")
  await page.getByRole("button",{name:"Practice",exact:true}).first().click()
  await page.getByRole("heading",{name:"Lines",exact:true}).waitFor()
  const canvas = page.locator("canvas")
  await canvas.waitFor({state:"visible"})
  const before = await canvas.screenshot()
  await page.locator('[data-move="4"]').click()
  await page.getByText("Row 2, column 2",{exact:true}).waitFor()
  assert.notDeepEqual(await canvas.screenshot(),before)
  await page.getByRole("button",{name:"Explore",exact:true}).click()
  await page.getByRole("button",{name:"Practice",exact:true}).nth(1).click()
  await page.getByRole("heading",{name:"Takeaway",exact:true}).waitFor()
  await canvas.waitFor({state:"visible"})
  await page.locator('[data-move="2"]').click()
  await page.getByText("Took 2",{exact:true}).waitFor()
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
    if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange",resolve,{once:true}))
  })
  await context.setOffline(true)
  await page.reload()
  await page.getByText("Took 2",{exact:true}).waitFor()
  await canvas.waitFor({state:"visible"})
  console.log("Preview passed: both raylib games, saved move replay offline and paid lobbies disabled.")
} finally {
  await browser.close()
}
