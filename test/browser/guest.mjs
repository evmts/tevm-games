// Two people on two devices play a free match from an invitation, lose the connection in the
// middle of it, rematch, and hand the record to a stranger.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ARCADE_BROWSER is chromium, webkit (the engine of every iPhone browser) or firefox.
const engine = process.env.ARCADE_BROWSER || "chromium"
const { [engine]: launcher } = await import(process.env.PLAYWRIGHT_MODULE || "@playwright/test")
const cwd = new URL("../../", import.meta.url)
const directory = await mkdtemp(join(tmpdir(), "arcade-guest-browser-"))
const env = { ...process.env, ARCADE_DATA_DIR: directory, ARCADE_PORT: "0" }
for (const name of ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL"]) delete env[name]
const server = spawn(process.execPath, ["--import=vibelang/register", "agent/serve.mjs"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
let browser
try {
  let log = ""
  server.stderr.on("data", data => { log += data })
  const url = await new Promise((resolve, reject) => {
    server.once("exit", () => reject(new Error("Local client exited. " + log)))
    server.stdout.on("data", data => { const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]) })
  })
  browser = await launcher.launch()
  const errors = []
  const shots = process.env.ARCADE_SCREENSHOT_DIR
  if (shots) await mkdir(shots, { recursive: true })
  const save = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, "guest-" + name + ".png"), fullPage: true }) }
  const person = async options => {
    const context = await browser.newContext({ reducedMotion: "reduce", acceptDownloads: true, ...options })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    page.on("pageerror", error => errors.push(error.message))
    return { context, page, button: name => page.getByRole("button", { name, exact: true }), status: () => page.locator(".status").innerText() }
  }
  const noSideScroll = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)

  // The host opens a table from the catalogue with one press.
  const host = await person({ viewport: { width: 1280, height: 900 }, colorScheme: "light" })
  await host.page.goto(url + "/#/games")
  await save(host.page, "catalog")
  const card = host.page.locator(".game", { has: host.page.getByRole("heading", { name: "Volley" }) })
  await card.getByRole("button", { name: "Play a friend" }).click()
  const link = await host.page.locator("[data-invite=link]").innerText()
  assert.match(link, /\/play\/volley#\/games\/t\/0x[0-9a-f]{32}$/)
  const preview = await (await fetch(link)).text()
  assert.match(preview, /<meta property="og:title" content="Play Volley with me">/)
  assert.equal((await fetch(preview.match(/property="og:image" content="([^"]+)"/)[1])).headers.get("content-type"), "image/png")
  assert.equal(host.page.url(), link)
  await host.page.getByAltText("Scan to join this table").waitFor()
  await save(host.page, "invite")

  // The guest is on a phone, has never been here and has no wallet.
  const guest = await person({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: "dark", ...(engine === "firefox" ? {} : { isMobile: true }) })
  await guest.page.goto(link)
  await guest.button("Take your seat").waitFor()
  assert.match(await guest.page.locator(".invite").innerText(), /No account, wallet or download/)
  assert.ok(await noSideScroll(guest.page))
  await save(guest.page, "invited")
  await guest.button("Take your seat").click()
  await guest.page.getByText("Your opponent to move.").waitFor()
  await host.page.getByText("Your move.", { exact: true }).waitFor()
  assert.equal(await host.page.title(), "Your move · Volley")

  // A third person watches the same link.
  const watcher = await person({ viewport: { width: 1000, height: 800 } })
  // Links sent before invitations had their own page still work, and end at the same address.
  await watcher.page.goto(link.replace("/play/volley#", "/#"))
  await watcher.page.getByText("Watching", { exact: true }).waitFor()
  assert.equal(await watcher.page.locator("[data-move]").count(), 0)
  assert.equal(watcher.page.url(), link)
  // A chat that drops the end of the link leaves a way to play.
  const lost = await person({})
  await lost.page.goto(url + "/play/volley")
  await lost.page.getByRole("heading", { name: "Volley" }).waitFor()
  assert.equal(lost.page.url(), url + "/#/games")

  const move = async (person, cell) => {
    await person.page.locator(`[data-move="${cell}"]`).click()
  }
  const reach = (person, count) => person.page.waitForFunction(total => document.querySelectorAll(".chip-confirmed").length === total, count)
  await move(host, 7)
  await reach(guest, 1)
  // Column 3 sends the guest to row 3: exactly five squares, all in that row.
  assert.deepEqual(await guest.page.locator("[data-move]").evaluateAll(all => all.map(one => one.dataset.move)), ["10", "11", "12", "13", "14"])
  await save(guest.page, "turn")
  // The host waits, and puts a reminder where the invitation went.
  assert.equal(await guest.page.locator("[data-remind]").count(), 0)
  // Only Chromium lets a test read the clipboard back.
  if (engine === "chromium") await host.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url })
  await host.button("Send a reminder").click()
  await host.page.locator("[data-remind=copied]").waitFor()
  if (engine === "chromium") assert.equal(await host.page.evaluate(() => navigator.clipboard.readText()), "Your move in Volley. " + link)
  await save(host.page, "reminder")

  // The guest loses the network, plays anyway, closes the page, and comes back online.
  await guest.context.setOffline(true)
  await move(guest, 10)
  await guest.page.locator(".chip-pending").waitFor()
  await guest.page.getByText("Your move is saved. It sends when you reconnect.").waitFor()
  await save(guest.page, "offline")
  await guest.context.setOffline(false)
  await guest.page.reload()
  await reach(guest, 2)
  await reach(host, 2)

  // Finish: the host takes the top row, one square at a time, where the rules allow it.
  let count = 2
  const people = [host, guest]
  while (!/win/.test(await host.status())) {
    const person = people[count % 2]
    const moves = await person.page.locator("[data-move]").evaluateAll(all => all.map(one => Number(one.dataset.move)))
    assert.ok(moves.length > 0, "no legal move is offered at move " + count)
    await move(person, moves[count % moves.length])
    count += 1
    await Promise.all([...people, watcher].map(one => reach(one, count)))
    assert.ok(count <= 25)
  }
  await guest.page.waitForFunction(() => /win/.test(document.querySelector(".status").textContent))
  assert.notEqual(await host.status(), await guest.status())
  await save(host.page, "finished")

  // Look back through the match, then return to the end.
  await host.button("First").click()
  await host.page.getByText(`Move 0 of ${count}`).waitFor()
  assert.equal(await host.page.locator(".volley-board .mark-1, .volley-board .mark-2").count(), 0)
  await host.button("Next").click()
  await host.page.getByText(`Move 1 of ${count}`).waitFor()
  assert.equal(await host.page.locator(".volley-board .mark-1").count(), 1)
  await host.button("Latest").click()

  // A stranger checks the saved file with the script this server hands out.
  const [download] = await Promise.all([host.page.waitForEvent("download"), host.button("Save match file").click()])
  const file = join(directory, download.suggestedFilename())
  await download.saveAs(file)
  // They paste the line the page prints. It names this file and this host, and pins the script.
  const command = await host.page.locator("[data-check=command]").innerText()
  assert.ok(command.includes(url + "/downloads/replay.mjs") && command.endsWith(" " + download.suggestedFilename()), command)
  const paste = line => execFileSync("sh", ["-c", line], { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  assert.match(paste(command), new RegExp(`wins\\. ${count} signed moves`))
  // A host that swaps the script is caught before the script runs.
  assert.throws(() => paste(command.replace(/echo '[0-9a-f]{4}/, "echo '0000")), error => !/signed moves/.test(error.stdout))

  // The replay link carries the match itself. It opens on a device that never saw the table.
  const { encodeRecord, parseRecordFile } = await import("../../src/record.ts")
  const { readFile } = await import("node:fs/promises")
  const replay = url + "/#/games/r/" + encodeRecord(parseRecordFile(await readFile(file, "utf8")))
  const stranger = await person({ viewport: { width: 1000, height: 800 } })
  const asked = []
  stranger.page.on("request", request => { if (request.url().includes("/api/tables")) asked.push(request.url()) })
  await stranger.page.goto(replay)
  await stranger.page.getByText("Verified replay").waitFor()
  await stranger.page.getByText(`Move 0 of ${count}`).waitFor()
  await stranger.button("Latest").click()
  await stranger.page.getByText(/player wins\./).waitFor()
  assert.deepEqual(asked, [], "a replay asked the host for the match")
  await save(stranger.page, "replay")
  // One changed character ends in a refusal, not in a different match.
  const at = replay.length - 40
  const forged = await person({})
  await forged.page.goto(replay.slice(0, at) + (replay[at] === "A" ? "B" : "A") + replay.slice(at + 1))
  await forged.page.getByText(/This record does not replay/).waitFor()

  // Rematch: one press each, seats swapped.
  await host.button("Rematch").click()
  await host.page.getByText("Free table, you move second").waitFor()
  await guest.page.getByText("Your opponent wants to play again.").waitFor()
  // The address of the rematch, opened from a message, is the guest's seat too.
  const second = await guest.context.newPage()
  await second.goto(host.page.url())
  await second.getByText("Free table, you move first").waitFor()
  await second.close()
  await guest.button("Join the rematch").click()
  await guest.page.getByText("Free table, you move first").waitFor()
  await guest.page.getByText("Your move.", { exact: true }).waitFor()
  await move(guest, 12)
  await reach(host, 1)
  // Another page of the arcade does not keep the address of an invitation.
  await watcher.page.evaluate(() => { location.hash = "#/games/create" })
  await watcher.page.waitForURL(url + "/#/games/create")
  // Leaving keeps the seat, and the table is one press away.
  await host.button("Leave table").click()
  await host.page.getByText("1 move played").waitFor()
  await host.page.getByRole("button", { name: /^Open Volley\. 1 move played/ }).click()
  await host.page.getByText("Your move.", { exact: true }).waitFor()
  assert.ok(await noSideScroll(guest.page))
  assert.deepEqual(errors, [])
  console.log(`Passed invitation, phone guest, spectator, offline move, reload, ${count}-move match, replay, saved record, forged link, rematch and return.`)
} finally {
  await browser?.close()
  server.kill()
  await rm(directory, { recursive: true, force: true })
}
