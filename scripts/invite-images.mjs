// Draws the pictures a chat shows for an invitation: public/invite/<game>.png, 1200 x 630.
//
//   PLAYWRIGHT_MODULE=/path/to/node_modules/playwright/index.mjs node scripts/invite-images.mjs
import { mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const out = fileURLToPath(new URL("../public/invite/", import.meta.url))
await mkdir(out, { recursive: true })

const mark = kind => kind === 1 ? "<i class=ring></i>" : kind === 2 ? "<i class=disc></i>" : ""
const grid = (side, cells, open = []) => `<div class=grid style="--side:${side}">` +
  cells.map((kind, at) => `<b class="${kind ? "taken" : open.includes(at) ? "open" : ""}">${mark(kind)}</b>`).join("") + "</div>"
const volley = Array(25).fill(0)
Object.assign(volley, { 7: 1, 11: 2, 6: 1, 5: 2, 1: 1 })
const games = {
  volley: ["Volley", "Your column is my next row.", grid(5, volley, [5, 8, 9].filter(at => !volley[at]))],
  lines: ["Lines", "Three in a row.", grid(3, [1, 0, 2, 0, 1, 0, 0, 0, 2], [8])],
  takeaway: ["Takeaway", "Take 1, 2 or 3. Last one wins.", `<div class=pile>${"<i class=disc></i>".repeat(9)}${"<i class=ring></i>".repeat(4)}</div>`]
}
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } })
for (const [name, [title, rule, board]] of Object.entries(games)) {
  await page.setContent(`<!doctype html><style>
    body { margin: 0; width: 1200px; height: 630px; display: grid; grid-template-columns: 1fr 470px; align-items: center; gap: 50px;
      padding: 0 80px; box-sizing: border-box; background: #f4f4f3; color: #202222; font-family: "DejaVu Sans", system-ui, sans-serif }
    h1 { font-size: 92px; margin: 0 0 18px; letter-spacing: -2px } p { font-size: 33px; line-height: 1.35; margin: 0 0 14px; color: #5c6160 }
    .grid { display: grid; grid-template-columns: repeat(var(--side), 1fr); gap: 10px; padding: 18px; border-radius: 24px; background: #d9dbd8 }
    b { aspect-ratio: 1; border-radius: 10px; background: #e6e7e4; display: grid; place-items: center } .taken, .open { background: #fcfdfb }
    .open { box-shadow: 0 0 0 4px #4e5655 } i { display: block; box-sizing: border-box; border-radius: 50%; width: 58%; aspect-ratio: 1 }
    .ring { border: 9px solid #4e5655 } .disc { background: #202222 } .pile { display: grid; grid-template-columns: repeat(4, 1fr); gap: 22px } .pile i { width: 100% }
  </style><main><h1>${title}</h1><p>${rule}</p><p>Free. No account or wallet.</p></main>${board}`)
  await page.screenshot({ path: out + name + ".png" })
}
await browser.close()
