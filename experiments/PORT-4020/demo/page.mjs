// The page shows positions and forwards moves. All rules and search run in the worker.
const { runtime, linked, games, worker: source } = globalThis.embedded
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0))
const $ = id => document.getElementById(id)
const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })))
const waiting = new Map()
let next = 0, session = 0
worker.onmessage = ({ data }) => {
  if (data.progress) { $("verdict").textContent = `Working out who should win… ${data.progress.toLocaleString()} positions`; return }
  const { resolve, reject } = waiting.get(data.id)
  waiting.delete(data.id)
  data.error ? reject(new Error(data.error)) : resolve(data.value)
}
const ask = (call, input) => new Promise((resolve, reject) => { waiting.set(++next, { resolve, reject }); worker.postMessage({ id: next, call, ...input }) })

let name = "", start, state, me = 0, columns = 0, solved = false, last = null
const outcomes = who => ({ 1: who === 0 ? "win" : "lose", 2: who === 1 ? "win" : "lose", 3: "draw" })

async function open(chosen, bytes) {
  const mine = ++session
  name = chosen
  document.body.dataset.ready = "no"
  $("board").replaceChildren(); $("position").textContent = ""; $("status").textContent = ""
  $("verdict").textContent = "Working out who should win…"
  try {
    const opened = await ask("open", { bytes })
    if (mine !== session) return
    start = opened.start; solved = opened.verdict !== null
    columns = { lines: 3, "thaw-5x2": 5, "thaw-5x5": 5 }[name] ?? 0
    $("verdict").textContent = opened.text ?? `No verdict: ${opened.why}. You can still play a strong opponent.`
    document.body.dataset.opened = opened.milliseconds.toFixed(1)
    await begin(0)
  } catch (error) { if (mine === session) $("verdict").textContent = "This game cannot be played: " + error.message }
}
async function begin(seat) { me = seat; state = start; last = null; await turn(++session) }

async function turn(mine) {
  document.body.dataset.ready = "no"
  for (;;) {
    const { result, options } = await ask("view", { state })
    if (mine !== session) return
    const mover = options[0]?.seat
    const over = result !== 0 || !options.length
    draw(options, !over && mover === me)
    $("position").textContent = columns ? "" : name === "takeaway" ? `${state[0]} left` : `Position: ${[...state].join(" ")}`
    if (over) $("status").textContent = result === 0 ? "Nobody can move." : { win: "You won.", lose: "You lost.", draw: "A draw." }[outcomes(me)[result]]
    else $("status").textContent = (last ? `Opponent played ${last}. ` : "") + (mover === me ? "Your move." : "Opponent is thinking.")
    if (over || mover === me) { document.body.dataset.ready = "yes"; return }
    const reply = await ask("reply", { state })
    if (mine !== session) return
    document.body.dataset.reply = reply.milliseconds.toFixed(1)
    last = columns ? place(reply.move[0]) : [...reply.move].join(" ")
    state = reply.state
  }
}
const place = i => `row ${Math.floor(i / columns) + 1}, column ${i % columns + 1}`

function draw(options, mine) {
  const focus = [...$("board").children].indexOf(document.activeElement)
  const hint = option => $("hints").checked && option.value ? `${outcomes(me)[option.value]}${option.depth ? " in " + (option.depth + 1) : ""}` : ""
  const button = (label, name, option, kind) => {
    const b = document.createElement("button")
    b.textContent = label
    if (kind) b.className = kind
    const note = option && mine ? hint(option) : ""
    if (note) b.append(Object.assign(document.createElement("small"), { textContent: note }))
    b.setAttribute("aria-label", name + (note ? ", " + note : ""))
    if (option && mine) b.onclick = () => play(option); else b.setAttribute("aria-disabled", "true")
    return b
  }
  const board = $("board")
  if (columns) {
    board.style.gridTemplateColumns = `repeat(${columns}, 64px)`
    board.replaceChildren(...Array.from(state, (cell, i) => button(["", "●", "▲", "·"][cell], `${place(i)}, ${["empty", me === 0 ? "yours" : "opponent's", me === 1 ? "yours" : "opponent's", "cold"][cell]}`,
      options.find(o => o.move[0] === i), cell === 1 ? "s1" : cell === 2 ? "s2" : "")))
  } else {
    board.style.gridTemplateColumns = "repeat(4, 64px)"
    board.replaceChildren(...options.map(o => button([...o.move].join(" "), "Move " + [...o.move].join(" "), o)))
  }
  if (focus >= 0) board.children[Math.min(focus, board.children.length - 1)]?.focus()
}
async function play(option) {
  const mine = ++session
  const after = await ask("play", { state, seat: option.seat, move: option.move })
  if (after && mine === session) { state = after; last = null; await turn(mine) }
}

$("as0").onclick = () => begin(0)
$("as1").onclick = () => begin(1)
$("hints").onchange = () => { if (document.body.dataset.ready === "yes") turn(++session) }
$("game").append(...Object.keys(games).map(name => new Option({ lines: "Lines", takeaway: "Takeaway", "thaw-5x2": "Thaw, 5 by 2", "thaw-5x5": "Thaw, 5 by 5" }[name], name)))
$("game").onchange = () => open($("game").value, decode(games[$("game").value]))
$("file").onchange = async () => { const file = $("file").files[0]; if (file) open("", new Uint8Array(await file.arrayBuffer())) }
await ask("boot", { runtime: decode(runtime), linked: decode(linked) })
await open("lines", decode(games.lines))
