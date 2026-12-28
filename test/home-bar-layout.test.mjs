import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test } from "node:test"

const css = readFileSync(new URL("../src/home/home.css", import.meta.url), "utf8")

test("the header does not become the containing block of the fixed tab bar", () => {
  const rule = /^\.hm-bar \{([^}]*)\}/m.exec(css)
  assert.ok(rule)
  assert.doesNotMatch(rule[1], /(?:^|[\s;])(?:backdrop-filter|filter|transform|perspective|contain|will-change)\s*:/)
})

test("on a phone the tabs dock to the viewport and leave the theme button reachable", {
  skip: process.env.PLAYWRIGHT_MODULE ? false : "set PLAYWRIGHT_MODULE to run in Chromium"
}, async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 800 } })
    await page.setContent(`<!doctype html><style>
      :root { --bar: 56px; --hit: 44px; --bg: #fff; --space-2: 8px; --space-3: 12px; --space-4: 16px }
      body { margin: 0 }
      ${css}</style>
      <div class="hm"><div class="hm-ui"><div class="hm-frame"><header class="hm-bar">
      <a class="hm-wordmark" href="#/">Base</a>
      <nav class="hm-tabs"><a class="hm-tab" href="#/">Wallet</a></nav>
      <button class="hm-theme">Auto</button></header></div></div></div>`)
    const seen = await page.evaluate(() => {
      const theme = document.querySelector(".hm-theme")
      const box = theme.getBoundingClientRect()
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      return { bottom: document.querySelector(".hm-tabs").getBoundingClientRect().bottom, reachable: hit === theme }
    })
    assert.deepEqual(seen, { bottom: 800, reachable: true })
  } finally {
    await browser.close()
  }
})
