// Two searches for a broken promise in sync/sync.mjs. The first runs thousands of random matches
// on a hostile network. The second visits every reachable state of a short match.
import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"
import { alternating, anySeat, createWorld, randomFrom } from "./support/sync-world.mjs"

const RUNS = Number(process.env.SYNC_RUNS || 150)
const SEED = Number(process.env.SYNC_SEED || 1)
const DEPTH = Number(process.env.SYNC_DEPTH || 4)
const [SHARD, SHARDS] = (process.env.SYNC_SHARD || "0/1").split("/").map(Number)

async function match(seed) {
  const random = randomFrom(seed)
  const chance = (p) => random() < p
  const trouble = random() * 0.5
  const signs = chance(0.5)
  // Turns alternate, or any seat may move, or a move that lost its turn also takes the next one.
  const style = ["alternate", "stack", "rebase"][seed % 3]
  // In one match of four, the browser sometimes refuses to read or to save.
  const flaky = seed % 4 === 3
  const counts = { played: 0, conflicts: 0, crashes: 0, unsaved: 0 }
  const world = createWorld({
    rules: style === "alternate" ? alternating : anySeat,
    ...(flaky ? { storageFails: (kind) => chance(kind === "read" ? 0.1 : 0.3) } : {}),
    route: () => ({
      request: chance(trouble) ? null : 1 + Math.floor(random() * 3000),
      reply: chance(trouble) ? null : 1 + Math.floor(random() * 3000),
      twice: chance(trouble / 2),
      stale: chance(trouble) ? 1 : 0
    })
  })
  // Seat 0 plays on a phone with two tabs and on a laptop. That is where conflicts come from.
  const seats = [["phone-1", "phone", 0], ["phone-2", "phone", 0], ["laptop", "laptop", 0], ["bob", "bob", 1]]
  const open = (name, device, seat) => world.open(name, {
    device, seat,
    ...(style === "rebase" ? { rebase: () => true } : signs ? {
      sign: () => new Promise((resolve, reject) => {
        const declines = chance(0.2)
        world.schedule(() => declines ? reject(new Error("declined")) : resolve("proof"), 1 + Math.floor(random() * 4000))
      })
    } : {})
  })
  for (const seat of seats) open(...seat)
  for (let step = 0; step < 60; step++) {
    const [name, device, seat] = seats[Math.floor(random() * seats.length)]
    if (chance(0.08)) {
      world.crash(name)
      open(name, device, seat)
      counts.crashes++
    } else if (world.play(name, `${name}#${step}`).ok) {
      counts.played++
      if (!world.tabs.get(name).replica.view().durable) counts.unsaved++
    }
    await world.run(Math.floor(random() * 4000))
  }
  world.setRoute(() => ({ request: 5, reply: 5 }))
  if (flaky) world.setStorageFails(() => false)
  await world.run(120_000)
  world.assertConverged()
  for (const [name] of seats) world.assertAccounted(name)
  world.assertRemembered()
  for (const { replica } of world.tabs.values()) {
    counts.conflicts += replica.view().outcomes.filter((outcome) => outcome.kind === "conflict").length
    replica.close()
  }
  const log = world.authority.pull()
  return { ...counts, turns: log.length, rebased: log.filter((event) => event.id.includes("#")).length }
}

test(`${RUNS} random matches converge, account for every move and never send two moves for one turn`, async (t) => {
  const total = { played: 0, conflicts: 0, crashes: 0, turns: 0, rebased: 0, unsaved: 0 }
  for (let run = 0; run < RUNS; run++) {
    const seed = SEED + run
    try {
      for (const [key, value] of Object.entries(await match(seed))) total[key] += value
    } catch (cause) { throw new Error(`Seed ${seed}. Repeat it with SYNC_SEED=${seed} SYNC_RUNS=1.`, { cause }) }
  }
  t.diagnostic(JSON.stringify(total))
  // A search that never meets trouble proves nothing.
  assert.ok(total.conflicts > RUNS / 10 && total.crashes > RUNS && total.turns > RUNS * 5 && total.rebased > RUNS / 10 && total.unsaved > RUNS / 10, JSON.stringify(total))
})

/**
 * The choices at each point: play on either device, reload the phone, or let any one pending
 * message or timer happen, in any order. Requests and answers can also be lost.
 */
async function explore(choices, seen) {
  const world = createWorld({ route: () => ({ request: 0, reply: 0 }) })
  const pace = { seat: 0, poll: 1000, timeout: 2000, maxDelay: 2000 }
  let moves = 0
  const open = () => world.open("phone", pace)
  open()
  world.open("laptop", pace)
  await flush()
  function actions() {
    const events = new Map(world.timers().map((timer) => [timer.label, timer]))
    return [
      ...(moves < 3 ? ["phone", "laptop"].map((name) => ["play " + name, () => { if (world.play(name, name + moves).ok) moves++ }]) : []),
      ["reload phone", () => { world.crash("phone"); open() }],
      ...[...events].flatMap(([label, timer]) => [
        [label, () => world.fire(timer)],
        ...(label === "timer" ? [] : [["lose " + label, () => world.lose(timer)]])
      ])
    ]
  }
  const path = []
  for (const choice of choices) {
    const [label, act] = actions()[choice]
    path.push(label)
    try { await act(); await flush() } catch (cause) { throw new Error(path.join(" > "), { cause }) }
  }
  const close = () => { for (const { replica } of world.tabs.values()) replica.close() }
  // IDs differ between paths that reach the same state. Number them by first appearance instead.
  const names = new Map()
  const key = JSON.stringify([
    world.authority.pull(), moves,
    [...world.tabs.values()].map(({ replica }) => replica.view()),
    [...world.disks.values()].map((disk) => disk.text),
    world.timers().map((timer) => timer.label).sort()
  ]).replaceAll(/\b(phone|laptop)(\d+)(?=\\*"|\])/g, (id) => names.get(id) ?? names.set(id, "#" + names.size).get(id))
  if (seen.has(key)) { close(); return 0 }
  seen.add(key)
  const count = actions().length
  // From every reachable state, a healed network must lead to agreement.
  try {
    await world.run(15_000)
    world.assertConverged()
    for (const name of world.tabs.keys()) world.assertAccounted(name)
  } catch (cause) { throw new Error(path.join(" > ") || "start", { cause }) }
  close()
  return count
}

test(`every state within ${DEPTH} steps of the start leads to agreement`, async (t) => {
  const seen = new Set()
  let frontier = [[]]
  let runs = 0
  for (let depth = 0; depth <= DEPTH; depth++) {
    const next = []
    for (const choices of frontier) {
      // SYNC_SHARD=i/n explores the paths whose first two steps fall into part i of n.
      if (depth === 2 && (choices[0] * 31 + choices[1]) % SHARDS !== SHARD) continue
      const count = await explore(choices, seen)
      runs++
      for (let choice = 0; choice < count; choice++) next.push([...choices, choice])
    }
    frontier = next
  }
  t.diagnostic(`${seen.size} distinct states, ${runs} runs`)
  assert.ok(seen.size > DEPTH)
})
