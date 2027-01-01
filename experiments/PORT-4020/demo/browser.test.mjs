// Plays the built page in a real Chrome from file://, with the network switched off. Uses only Node.
// CHROME=/path/to/chrome node demo/browser.test.mjs
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { out } from "../src/load.mjs"

const chrome = spawn(process.env.CHROME || "google-chrome", ["--headless=new", "--no-first-run", "--disable-background-networking", "--disable-component-update", "--disable-gpu", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
  "--user-data-dir=" + mkdtempSync(join(out, "chrome-")), "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] })
try {
  const address = await new Promise((resolve, reject) => {
    let log = ""
    chrome.stderr.on("data", d => { log += d; const m = /ws:\/\/\S+/.exec(log); if (m) resolve(m[0]) })
    chrome.on("exit", () => reject(new Error("Chrome stopped: " + log)))
  })
  const pages = await (await fetch(`http://${new URL(address).host}/json`)).json()
  const socket = new WebSocket(pages.find(p => p.type === "page").webSocketDebuggerUrl)
  await new Promise(resolve => { socket.onopen = resolve })
  let id = 0
  const waiting = new Map(), problems = []
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id) }
    if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description)
  }
  const send = (method, params = {}) => new Promise(resolve => { waiting.set(++id, resolve); socket.send(JSON.stringify({ id, method, params })) })
  const js = async expression => {
    const { result } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description)
    return result.result.value
  }
  const until = async expression => { for (let i = 0; i < 1200; i++) { if (await js(expression)) return; await new Promise(r => setTimeout(r, 25)) } throw new Error("Timed out: " + expression + " " + problems) }
  const ready = () => until("document.body?.dataset.ready==='yes'")
  const text = name => js(`document.getElementById("${name}").textContent`)
  const choose = async name => { await js(`(()=>{const g=document.getElementById("game");g.value="${name}";document.body.dataset.ready="no";g.dispatchEvent(new Event("change"))})()`); await ready() }
  const click = async selector => { await js(`(()=>{document.body.dataset.ready="no";(${selector}).click()})()`); await ready() }
  const legal = "[...document.querySelectorAll('#board button:not([aria-disabled])')]"
  const over = async () => /You won|You lost|A draw|Nobody/.test(await text("status"))
  const report = {}

  await send("Runtime.enable"); await send("Network.enable")
  await send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
  await send("Page.navigate", { url: pathToFileURL(join(out, "play.html")).href })
  await ready()
  assert.match(await text("verdict"), /^Fair/)

  for (const [name, verdict] of [["lines", /^Fair/], ["takeaway", /^One-sided: whoever moves first/], ["thaw-5x2", /^(Fair|One-sided)/], ["thaw-5x5", /^No verdict/]]) {
    await choose(name)
    assert.match(await text("verdict"), verdict)
    report[name] = { verdict: await text("verdict"), openMs: +await js("document.body.dataset.opened"), replyMs: [], results: [] }
    for (const seat of [0, 1]) {
      await click(`document.getElementById("as${seat}")`)
      for (let i = 0; !await over(); i++) {
        await click(`${legal}[${i * 7} % ${legal}.length]`)
        report[name].replyMs.push(+await js("document.body.dataset.reply"))
      }
      report[name].results.push(await text("status"))
      if (name === "lines") assert.notEqual(report[name].results.at(-1), "You won.")
    }
    report[name].replyMs = { max: Math.max(...report[name].replyMs), count: report[name].replyMs.length }
    if (name === "takeaway") assert.equal(report[name].results[1], "You lost.")
  }

  // Following the hints from the winning seat beats the perfect opponent.
  await choose("takeaway")
  await click(`document.getElementById("as0")`)
  await js(`document.getElementById("hints").checked||document.getElementById("hints").click()`)
  await ready()
  while (!await over()) await click(`${legal}.find(b=>b.getAttribute("aria-label").includes("win"))`)
  report.withHints = await text("status")
  assert.equal(await text("position"), "0 left")
  assert.equal(report.withHints, "You won.")

  assert.equal(await js("[...document.querySelectorAll('button,select,input')].every(e=>e.textContent||e.getAttribute('aria-label')||e.labels?.length)"), true)
  // A module from disk, unknown to the page. Then one that is not a game.
  const load = async (file, done) => {
    const { result: { result } } = await send("Runtime.evaluate", { expression: `document.getElementById("file")` })
    await js("document.getElementById('verdict').textContent=''")
    await send("DOM.setFileInputFiles", { files: [file], objectId: result.objectId })
    await until(done)
    return text("verdict")
  }
  report.fromDisk = await load(join(out, "probe-stuck.wasm"), "/^(Fair|One)/.test(document.getElementById('verdict').textContent)")
  assert.match(report.fromDisk, /Warning: 1 position/)
  report.notAGame = await load(join(out, "kernel-linked.wasm"), "/cannot/.test(document.getElementById('verdict').textContent)")
  await choose("lines")
  await click(`document.getElementById("as0")`)
  await click(`${legal}[4]`)
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 760, deviceScaleFactor: 2, mobile: true })
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true })
  writeFileSync(join(out, "page.png"), Buffer.from(shot.result.data, "base64"))
  assert.deepEqual(problems, [])
  console.log(JSON.stringify(report, null, 1))
} finally { chrome.kill() }
