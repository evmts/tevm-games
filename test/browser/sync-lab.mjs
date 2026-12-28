// Plays the lab's failures in Chromium: node test/browser/sync-lab.mjs
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const file = join(await mkdtemp(join(tmpdir(), "sync-lab-")), "lab.html")
execFileSync(process.execPath, [new URL("../../sync/lab/build.mjs", import.meta.url).pathname, file])
const capture = process.env.ARCADE_SCREENSHOT_DIR
if (capture) await mkdir(capture, { recursive: true })

const browser = await chromium.launch()
async function open(options = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: "light", ...options })
  page.faults = []
  page.on("pageerror", (error) => page.faults.push(error.message))
  page.on("request", (request) => { if (!/^(file|data):/.test(request.url())) page.faults.push("request to " + request.url()) })
  await page.goto(pathToFileURL(file).href)
  await page.locator("#log li").first().waitFor()
  page.shot = (name) => capture ? page.screenshot({ path: join(capture, name + ".png"), fullPage: true }) : undefined
  return page
}
const story = async (name, finalWords) => {
  const page = await open()
  await page.locator("#delay").fill("400")
  await page.getByRole("button", { name }).click()
  return { page, done: () => page.getByText(finalWords).waitFor({ timeout: 30_000 }) }
}
const phoneIn = (page) => page.getByRole("article", { name: "Phone" })
const turns = (page) => page.evaluate(() => globalThis.lab.log().map(({ seat, data }) => [seat, data]))

const checks = {
  async "a click is on the board in the same frame"() {
    const page = await open()
    await page.locator("#delay").fill("3000")
    const changed = await page.evaluate(() => {
      const cell = document.querySelector('[data-device="phone"] .cell:nth-child(5)')
      const start = performance.now()
      cell.click()
      return { mark: cell.querySelector(".waiting") !== null, ms: performance.now() - start }
    })
    assert.equal(changed.mark, true)
    assert.ok(changed.ms < 16, `${changed.ms} ms`)
    assert.deepEqual(await turns(page), [])
    console.log(`  click to board: ${changed.ms.toFixed(1)} ms with 3 s each way`)
    return page
  },
  async "a lost answer keeps the move"() {
    const { page, done } = await story("The answer is lost", "found its own move there")
    await done()
    assert.equal((await turns(page))[0].join(), "0,0x04")
    assert.equal(await phoneIn(page).getByRole("alert").count(), 0)
    await page.shot("lost-answer")
    return page
  },
  async "a reload offline keeps the move"() {
    const { page, done } = await story("Reload while offline", "in the turn list once")
    await page.getByText("come back from the phone").waitFor({ timeout: 20_000 })
    await page.waitForTimeout(1200)
    assert.equal(await phoneIn(page).getByRole("button", { name: "centre, yours, waiting" }).count(), 1)
    assert.deepEqual(await turns(page), [])
    await page.shot("reload-offline")
    await done()
    assert.equal((await turns(page)).filter(([, data]) => data === "0x04").length, 1)
    return page
  },
  async "a conflict names both moves"() {
    const { page, done } = await story("Two devices, one turn", "Both boards are the same again")
    await done()
    assert.match(await phoneIn(page).getByRole("alert").innerText(), /Not used: centre\. Your other device took turn 1 first with top left\./)
    await page.shot("conflict")
    await phoneIn(page).getByRole("button", { name: "OK" }).click()
    assert.equal(await phoneIn(page).getByRole("alert").count(), 0)
    return page
  },
  async "the keyboard plays a whole game and both devices agree"() {
    const page = await open()
    await page.locator("#delay").fill("0")
    for (let move = 0; move < 5; move++) {
      const free = phoneIn(page).locator(".cell:not(:disabled)")
      const over = await page.waitForFunction(() => document.querySelector('[data-device="phone"] .cell:not(:disabled)') ? "play"
        : /agree/.test(document.querySelector('[data-device="phone"] .state').textContent) ? "over" : false)
      if (await over.jsonValue() === "over") break
      await free.first().focus()
      await page.keyboard.press("Enter")
      await page.waitForTimeout(100)
    }
    await phoneIn(page).getByText(/hub agree/).waitFor()
    await page.getByRole("article", { name: "Laptop" }).getByText(/hub agree/).waitFor()
    await page.shot("finished")
    return page
  },
  async "phone width, dark, reduced motion"() {
    const page = await open({ viewport: { width: 390, height: 844 }, colorScheme: "dark", reducedMotion: "reduce" })
    await phoneIn(page).locator(".cell").nth(4).click()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "the page scrolls sideways")
    await page.shot("narrow-dark")
    return page
  }
}
try {
  // Independent pages, so they run together.
  await Promise.all(Object.entries(checks).map(async ([name, check]) => {
    const page = await check().catch((cause) => { throw new Error(name, { cause }) })
    assert.deepEqual(page.faults, [], name)
    console.log("ok " + name)
  }))
} finally { await browser.close() }
