import { createAuthority, createReplica } from "../sync.mjs"
import { wasmRules } from "../wasm.mjs"
import { LINES } from "./module.mjs"

// The committed Lines module, run directly. It has no imports, so a fresh instance is the whole host.
const compiled = await WebAssembly.compile(LINES)
function run(_module, op, state, seat, move) {
  const game = new WebAssembly.Instance(compiled, {}).exports
  const at = game.game_buffer()
  const memory = new Uint8Array(game.memory.buffer)
  memory.set(state, at)
  memory.set(move, at + 4096)
  const size = [() => game.game_initial(), () => game.game_step(state.length, seat, move.length), () => game.game_result(state.length)][op]()
  if (size < 0) return { ok: false, reason: "rejected" }
  return { ok: true, output: op === 2 ? Uint8Array.of(size) : memory.slice(at, at + size) }
}
const rules = wasmRules(run, LINES)

const YOU = 0
const RIVAL = 1
const LINE = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]]
const PLACES = ["top left", "top", "top right", "left", "centre", "right", "bottom left", "bottom", "bottom right"]
const cellsOf = (state) => state.slice(2).match(/../g).map(Number)
const cellOf = (data) => Number.parseInt(data.slice(2), 16)
const place = (data) => PLACES[cellOf(data)]
const moveTo = (cell) => "0x0" + cell
const $ = (selector, root = document) => root.querySelector(selector)
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches

let hub
let arrivals = new Map()
let game = 0
const delay = () => Number($("#delay").value)
const pause = (ms) => new Promise((done) => setTimeout(done, ms))

// ---------------------------------------------------------------- the network

function packet(device, kind, forward, lost) {
  const wire = $(`[data-wire="${device.name}"]`)
  if (!wire || calm || delay() < 100) return
  const dot = document.createElement("i")
  dot.className = `packet ${kind}`
  wire.append(dot)
  const [from, to] = forward === device.leftward ? ["100%", "0%"] : ["0%", "100%"]
  const frames = lost
    ? [{ left: from, opacity: 1 }, { left: "50%", opacity: 1, offset: 0.8 }, { left: "50%", opacity: 0, scale: 2.5 }]
    : [{ left: from }, { left: to }]
  dot.animate(frames, { duration: delay(), easing: "linear", fill: "forwards" }).finished.finally(() => dot.remove())
}

/** A dropped message never answers. The replica's own time limit has to notice. */
const never = new Promise(() => {})

async function send(device, kind, serve) {
  if (device.cut) { await pause(120); throw new Error("offline") }
  packet(device, kind, true, false)
  await pause(delay())
  if (device.cut) return never
  const answer = structuredClone(serve())
  if (kind === "move" && device.loseNext) {
    device.loseNext = false
    packet(device, "reply", false, true)
    draw(device)
    return never
  }
  packet(device, kind === "move" ? "reply" : "", false, false)
  await pause(delay())
  if (device.cut) return never
  return answer
}

const transportOf = (device) => {
  const here = game
  const guard = () => { if (here !== game) throw new Error("This game is over.") }
  return {
    pull: () => send(device, "", () => { guard(); return hub.pull() }),
    push: (move) => send(device, "move", () => {
      guard()
      const answer = hub.push(move)
      arrivals.set(move.id, (arrivals.get(move.id) ?? 0) + 1)
      drawHub(answer.status === "appended" ? move.turn : -1)
      return answer
    })
  }
}

// ---------------------------------------------------------------- devices

function connect(device, seat) {
  device.replica?.close()
  device.replica = createReplica({
    rules, seat, transport: transportOf(device),
    storage: { read: () => device.disk, write: (text) => { device.disk = text } },
    poll: 900, timeout: 2 * delay() + 1500, maxDelay: 4000
  })
  device.replica.subscribe(() => device.changed())
  void device.replica.start()
  device.changed()
}

const devices = ["phone", "laptop"].map((name) => {
  const root = $(`[data-device="${name}"]`)
  root.append($("#device").content.cloneNode(true))
  $("h2", root).textContent = name === "phone" ? "Phone" : "Laptop"
  $("h2", root).id = name + "-name"
  const board = $(".board", root)
  board.setAttribute("aria-label", `Board on your ${name}`)
  const device = { name, root, cells: [], disk: null, cut: false, loseNext: false, leftward: name === "laptop", changed: () => draw(device) }
  for (let cell = 0; cell < 9; cell++) {
    const button = document.createElement("button")
    button.className = "cell"
    button.addEventListener("click", () => { device.replica.play(moveTo(cell)); tell("Dashed means the hub has not recorded the move yet.") })
    board.append(button)
    device.cells.push(button)
  }
  root.addEventListener("click", (event) => {
    const act = event.target.closest("[data-act]")?.dataset.act
    if (act === "cut") setCut(device, !device.cut)
    if (act === "lose") { device.loseNext = !device.loseNext; draw(device) }
    if (act === "reload") void reload(device)
    if (act === "dismiss") device.replica.dismiss()
  })
  return device
})
const [phone, laptop] = devices

function setCut(device, cut) {
  device.cut = cut
  $(`[data-wire="${device.name}"]`).classList.toggle("cut", cut)
  if (!cut) void device.replica.sync()
  draw(device)
}

/** The page goes away with everything in memory. Only its storage stays. */
async function reload(device) {
  device.replica.close()
  device.root.classList.add("reloading")
  await pause(450)
  device.root.classList.remove("reloading")
  connect(device, YOU)
}

const rival = {
  name: "rival", disk: null, cut: false,
  changed() {
    clearTimeout(this.thinking)
    const view = this.replica?.view()
    if (!view || view.undecided || view.confirmed.length < 3) return
    const cells = cellsOf(view.state)
    if (view.moves.length % 2 !== RIVAL || rules.result(view.state) !== 0) return
    const finish = (seat) => LINE.map((line) => {
      const rest = line.filter((cell) => cells[cell] === 0)
      return rest.length === 1 && line.filter((cell) => cells[cell] === seat + 1).length === 2 ? rest[0] : -1
    }).find((cell) => cell >= 0)
    const cell = finish(RIVAL) ?? finish(YOU) ?? [4, 0, 2, 6, 8, 1, 3, 5, 7].find((free) => cells[free] === 0)
    this.thinking = setTimeout(() => this.replica.play(moveTo(cell)), 700)
  }
}

// ---------------------------------------------------------------- drawing

const RING = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle class="you" cx="12" cy="12" r="8"/></svg>'
const CROSS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="rival" d="M6 6 18 18M18 6 6 18"/></svg>'

function sentence(view) {
  if (view.broken) return `Stopped. ${view.broken}`
  const waiting = view.moves.at(-1)
  if (waiting?.status === "undelivered") return `Your move (${place(waiting.data)}) is saved here. Sending it again until the hub answers.`
  if (waiting?.status === "sending") return `Your move (${place(waiting.data)}) is on its way.`
  const result = rules.result(view.confirmed)
  if (result === 3) return "A draw. Both devices and the hub agree."
  if (result) return `${result - 1 === YOU ? "You win" : "The rival wins"}. Both devices and the hub agree.`
  if (view.link === "offline") return "No connection. This is the last board the hub confirmed."
  return view.moves.length % 2 === YOU ? "Your turn." : "The rival is thinking."
}

function draw(device) {
  const { root } = device
  if (!device.replica) return
  const view = device.replica.view()
  const cells = cellsOf(view.state)
  const waiting = new Set(view.moves.filter((move) => move.status !== "confirmed").map((move) => cellOf(move.data)))
  const over = rules.result(view.state) !== 0
  const line = over ? LINE.find(([a, b, c]) => cells[a] && cells[a] === cells[b] && cells[b] === cells[c]) ?? [] : []
  const yours = view.moves.length % 2 === YOU && !over && !view.broken
  for (const [cell, button] of device.cells.entries()) {
    const seat = cells[cell] - 1
    button.innerHTML = seat < 0 ? "" : seat === YOU ? RING : CROSS
    if (waiting.has(cell)) $("circle, path", button).classList.add("waiting")
    button.classList.toggle("won", line.includes(cell))
    button.disabled = seat >= 0 || !yours
    button.setAttribute("aria-label", PLACES[cell] + (seat < 0 ? ", empty" : seat === YOU ? ", yours" + (waiting.has(cell) ? ", waiting" : "") : ", rival"))
  }
  $(".link", root).textContent = device.cut ? "Cut" : view.link === "online" ? "Connected" : "Connecting"
  $(".link", root).dataset.link = device.cut ? "cut" : view.link
  const text = sentence(view)
  if ($(".state", root).textContent !== text) $(".state", root).textContent = text
  $('[data-act="cut"]', root).setAttribute("aria-pressed", String(device.cut))
  $('[data-act="cut"]', root).textContent = device.cut ? "Reconnect" : "Cut connection"
  $('[data-act="lose"]', root).setAttribute("aria-pressed", String(device.loseNext))
  const box = $(".outcomes", root)
  const story = view.outcomes.map((outcome) => outcome.kind === "conflict"
    ? `Not used: ${place(outcome.move.data)}. Your other device took turn ${outcome.move.turn + 1} first with ${place(outcome.winner.data)}.`
    : `Not used: ${place(outcome.move.data)}. ${outcome.reason}`)
  if (box.dataset.story !== story.join()) {
    box.dataset.story = story.join()
    box.replaceChildren(...story.map((line) => {
      const card = document.createElement("div")
      card.className = "outcome"
      card.setAttribute("role", "alert")
      card.append(line, document.createElement("br"))
      const close = document.createElement("button")
      close.dataset.act = "dismiss"
      close.textContent = "OK"
      card.append(close)
      return card
    }))
  }
}

function drawHub(fresh = -1) {
  const events = hub.pull()
  $("#log").replaceChildren(...Array.from({ length: 9 }, (_, turn) => {
    const row = document.createElement("li")
    const event = events[turn]
    row.append(String(turn + 1))
    const what = document.createElement("span")
    what.textContent = event ? `${event.seat === YOU ? "You" : "Rival"}, ${place(event.data)}` : "Empty"
    row.append(what)
    if (!event) row.className = "empty"
    else if (turn === fresh) row.className = "fresh"
    const times = event ? arrivals.get(event.id) ?? 1 : 1
    if (times > 1) {
      const note = document.createElement("small")
      note.textContent = `Arrived ${times} times, recorded once`
      row.append(note)
    }
    return row
  }))
}

// ---------------------------------------------------------------- stories

function start() {
  game++
  clearTimeout(rival.thinking)
  hub = createAuthority({ rules })
  arrivals = new Map()
  for (const device of [phone, laptop, rival]) {
    device.disk = null
    device.cut = false
    device.loseNext = false
    connect(device, device === rival ? RIVAL : YOU)
  }
  for (const device of devices) setCut(device, false)
  drawHub()
}

const tell = (text) => { $("#caption").textContent = text }

/** Each step waits for what it describes, so a story reads the same at any speed. */
async function until(mine, ready) {
  for (let tries = 0; tries < 300; tries++) {
    if (mine !== game) throw new Error("replaced")
    if (ready()) return
    await pause(100)
  }
}
const settled = (device) => device.replica.view().undecided === 0

const stories = {
  async answer(mine) {
    tell("Your phone plays the centre. The hub will record it, but the answer gets lost on the way back.")
    phone.loseNext = true
    draw(phone)
    await pause(1200)
    phone.replica.play(moveTo(4))
    await until(mine, () => hub.pull().length > 0)
    await until(mine, () => settled(phone))
    tell("The phone never heard back, yet it did not take the move away or ask you again. It read the turn list and found its own move there.")
  },
  async reload(mine) {
    tell("Your phone loses its connection, and you play the centre anyway.")
    await pause(900)
    setCut(phone, true)
    await pause(900)
    phone.replica.play(moveTo(4))
    await pause(2200)
    tell("Now the page reloads. The board and the waiting move come back from the phone's own storage.")
    await reload(phone)
    await pause(2800)
    tell("The connection returns. The saved move goes out, with no second tap.")
    setCut(phone, false)
    await until(mine, () => settled(phone))
    tell("The move is in the turn list once.")
  },
  async race(mine) {
    tell("Your phone is offline and plays the centre. It shows the move as waiting.")
    setCut(phone, true)
    await pause(600)
    phone.replica.play(moveTo(4))
    await pause(1800)
    tell("Your laptop plays the top left for the same turn. The hub takes the first move to arrive.")
    laptop.replica.play(moveTo(0))
    await until(mine, () => hub.pull().length > 0)
    await pause(1600)
    tell("The phone reconnects. Two moves want turn 1, and the turn list holds only one.")
    setCut(phone, false)
    await until(mine, () => phone.replica.view().outcomes.length > 0)
    tell("The phone names the move that won and the one that was not used. Both boards are the same again.")
  },
  async free() { tell("Play a cell on either device. Break something while the move is on its way.") }
}

$(".stories").addEventListener("click", (event) => {
  const name = event.target.closest("[data-story]")?.dataset.story
  if (!name) return
  start()
  const mine = game
  stories[name](mine).catch((cause) => { if (cause.message !== "replaced") throw cause })
})
$("#delay").addEventListener("input", () => { $("#delay-text").textContent = (delay() / 1000).toFixed(1) + " s" })

start()
// For the browser test.
globalThis.lab = { devices, hub: () => hub, log: () => hub.pull() }
