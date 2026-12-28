import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { openHost } from "../agent/host.mjs"
import { nodeGameLayer } from "../agent/runtime.mjs"
import { GameRuntime, InvalidGameCall, resultOf, stateAfter } from "../channel/Rules.vibe"
import { chooseMove, legalMoves, MAX_WORK } from "../src/opponent.vibe"
import { ArcadeStore } from "../src/state/store.ts"
import { SYNC } from "../src/state/types.ts"
import { base, gameModule, op } from "./support/wasm-game.mjs"

const games = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url)))
const rules = ManagedRuntime.make(nodeGameLayer)
test.after(() => rules.dispose())
const run = effect => rules.runPromise(effect)
const reasonOf = effect => run(Effect.map(Effect.flip(effect), failure => failure.reason))
const hex = bytes => "0x" + Buffer.from(bytes).toString("hex")

// The rules written a second time in plain JavaScript, with a full search. The computer never sees them.
const oracles = {
  takeaway: {
    initial: [13, 0],
    turn: ([, seat]) => seat,
    moves: ([pile]) => [1, 2, 3].filter(take => take <= pile),
    after: ([pile, seat], take) => [pile - take, 1 - seat],
    winner: ([pile, seat]) => pile > 0 ? null : 1 - seat
  },
  lines: {
    initial: Array(9).fill(0),
    turn: board => board.filter(Boolean).length % 2,
    moves: board => board.flatMap((cell, at) => cell ? [] : [at]),
    after: (board, at) => board.map((cell, index) => index === at ? board.filter(Boolean).length % 2 + 1 : cell),
    winner: board => {
      for (const [a, b, c] of [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]]) {
        if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a] - 1
      }
      return board.every(Boolean) ? "draw" : null
    }
  },
  // 25 cells, then the row the next stone must land in, or 5 for any row.
  volley: {
    initial: [...Array(25).fill(0), 5],
    turn: state => state.slice(0, 25).filter(Boolean).length % 2,
    moves: state => state.slice(0, 25).flatMap((cell, at) => !cell && [5, Math.floor(at / 5)].includes(state[25]) ? [at] : []),
    after: (state, at) => {
      const cells = state.slice(0, 25)
      cells[at] = cells.filter(Boolean).length % 2 + 1
      const row = at % 5
      return [...cells, cells.slice(row * 5, row * 5 + 5).every(Boolean) ? 5 : row]
    },
    winner: state => {
      const owner = (row, column) => row < 5 && column >= 0 && column < 5 ? state[row * 5 + column] : 0
      for (let row = 0; row < 5; row++) for (let column = 0; column < 5; column++) {
        for (const [down, right] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
          const line = [0, 1, 2, 3].map(step => owner(row + down * step, column + right * step))
          if (line[0] && line.every(cell => cell === line[0])) return line[0] - 1
        }
      }
      return state.slice(0, 25).every(Boolean) ? 1 : null
    }
  }
}
/** 1 when the seat to move can force a win, 0 for a draw, -1 when it loses against best play. */
function valueFor(game, state, memo = new Map()) {
  const key = String(state)
  if (!memo.has(key)) {
    const winner = game.winner(state)
    memo.set(key, winner === "draw" ? 0 : winner !== null ? (winner === game.turn(state) ? 1 : -1)
      : Math.max(...game.moves(state).map(move => -valueFor(game, game.after(state, move), memo))))
  }
  return memo.get(key)
}

/**
 * A game given as rows of [state, seat, move, next state] and a map of finished states to results.
 * Every state is one byte and the game starts at 0. Any other call is refused.
 */
function tableGame(rows, results, moveLength = 1) {
  const same = (value, expected) => [...value, ...op.const(expected), ...op.sub]
  const or = [0x72]
  const byteAt = address => [...op.const(address), ...op.load8]
  const step = rows.flatMap(([state, seat, move, next]) => [
    ...same(byteAt(base), state), ...same(op.get(1), seat), ...or, ...same(byteAt(base + 4096), move), ...or,
    ...same(op.get(2), moveLength), ...or, ...op.eqz,
    ...op.if([...op.const(base), ...op.const(next), ...op.store8, ...op.const(1), ...op.return])
  ])
  const result = Object.entries(results).flatMap(([state, code]) => [
    ...same(byteAt(base), Number(state)), ...op.eqz, ...op.if([...op.const(code), ...op.return])
  ])
  return { runtime: hex(gameModule({ step: [...step, ...op.const(-1)], result: [...result, ...op.const(0)] })) }
}

/** Every position of `count` Volley games played with seeded moves, the finished one last. */
function volleyPositions(seed, count) {
  const { initial, moves, after, winner } = oracles.volley
  const positions = []
  for (let game = 0; game < count; game++) {
    for (let state = initial; ; state = after(state, moves(state)[seed % moves(state).length])) {
      positions.push(state)
      if (winner(state) !== null) break
      seed = Math.imul(seed, 48271) >>> 1
    }
  }
  return positions
}

test("the legal moves are exactly the ones the rules accept, in every Takeaway position and along Lines and Volley games", async () => {
  const positions = { takeaway: [], lines: [], volley: volleyPositions(1, 3) }
  for (let pile = 0; pile <= 13; pile++) for (const seat of [0, 1]) positions.takeaway.push([pile, seat])
  for (const order of [[4, 0, 8, 2, 6, 1, 3, 5, 7], [0, 1, 2, 4, 3, 5, 7, 6, 8]]) {
    let board = oracles.lines.initial
    for (const cell of order) {
      positions.lines.push(board)
      if (oracles.lines.winner(board) !== null) break
      board = oracles.lines.after(board, cell)
    }
  }
  for (const [name, states] of Object.entries(positions)) {
    const oracle = oracles[name]
    for (const state of states) {
      const expected = oracle.winner(state) !== null ? []
        : oracle.moves(state).map(move => ({ seat: oracle.turn(state), data: hex([move]) }))
      assert.deepEqual(await run(legalMoves(games[name], hex(state))), expected, name + " " + state)
    }
  }
})

test("the computer wins every Takeaway position that can be won, for either seat", async () => {
  let won = 0
  for (let pile = 1; pile <= 13; pile++) for (const seat of [0, 1]) {
    const state = [pile, seat]
    const choice = await run(chooseMove(games.takeaway, hex(state)))
    assert.equal(choice.seat, seat)
    const next = oracles.takeaway.after(state, Number(choice.data))
    assert.equal(-valueFor(oracles.takeaway, next), valueFor(oracles.takeaway, state), "pile " + pile)
    if (valueFor(oracles.takeaway, state) === 1) won++
  }
  // 13 piles, less the multiples of four, for two seats.
  assert.equal(won, 20)
})

/** Plays `choose` against every line of play the other seat has. Returns how often each side came out ahead. */
async function everyGame(seat, choose) {
  const seen = new Map()
  const tally = { won: 0, lost: 0, drawn: 0 }
  const visit = async board => {
    const winner = oracles.lines.winner(board)
    if (winner !== null) {
      tally[winner === "draw" ? "drawn" : winner === seat ? "won" : "lost"]++
      return
    }
    const key = String(board)
    if (seen.has(key)) return
    seen.set(key, true)
    if (oracles.lines.turn(board) !== seat) {
      for (const cell of oracles.lines.moves(board)) await visit(oracles.lines.after(board, cell))
    } else {
      const cell = await choose(board)
      assert.ok(oracles.lines.moves(board).includes(cell), "illegal cell " + cell + " at " + board)
      await visit(oracles.lines.after(board, cell))
    }
  }
  await visit(oracles.lines.initial)
  return tally
}

/**
 * One game on V8, with one instance for every call. The searches below make about a million calls, too
 * many for the pinned interpreter in a unit test. The games keep nothing between calls, and
 * test/fuzz-hostile.mjs and bench/run.mjs hold the two engines equal.
 */
const onV8 = name => {
  const { exports: native } = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(games[name].runtime.slice(2), "hex")))
  return Layer.succeed(GameRuntime, GameRuntime.of({
    run: (_module, operation, state, seat, move) => {
      const memory = new Uint8Array(native.memory.buffer)
      const at = native.game_buffer()
      memory.set(state, at)
      memory.set(move, at + 4096)
      if (operation === 2) return Effect.succeed(Uint8Array.of(native.game_result(state.length)))
      const length = native.game_step(state.length, seat, move.length)
      return length < 0 ? Effect.fail(new InvalidGameCall({ method: "step", reason: "rejected" }))
        : Effect.succeed(memory.slice(at, at + length))
    }
  }))
}

test("no line of play beats the computer at Lines, whichever seat it holds", async t => {
  const lines = onV8("lines")
  const quick = board => Effect.runPromise(Effect.provide(chooseMove(games.lines, hex(board)), lines))
  const computer = async board => Number((await quick(board)).data)
  for (const seat of [0, 1]) {
    const tally = await everyGame(seat, computer)
    t.diagnostic("Computer in seat " + seat + ": " + JSON.stringify(tally))
    assert.equal(tally.lost, 0)
    assert.ok(tally.won > 0 && tally.drawn > 0)
  }
  // The shipped interpreter chooses the same moves for the same work.
  for (const board of [oracles.lines.initial, [0, 0, 0, 0, 1, 0, 0, 0, 0], [1, 0, 0, 0, 2, 0, 0, 0, 1], [1, 2, 0, 0, 1, 0, 0, 0, 2]]) {
    assert.deepEqual(await run(chooseMove(games.lines, hex(board))), await quick(board))
  }
  // Negative control: a player that takes the first legal move loses, so the check above can fail.
  for (const seat of [0, 1]) {
    assert.ok((await everyGame(seat, async board => oracles.lines.moves(board)[0])).lost > 0)
  }
})

test("at Volley the computer takes a win it can reach and avoids a loss on the next move", async t => {
  const { moves, after, turn, winner } = oracles.volley
  const volley = onV8("volley")
  const quick = state => Effect.runPromise(Effect.provide(chooseMove(games.volley, hex(state)), volley))
  const winsNow = state => moves(state).filter(move => winner(after(state, move)) === turn(state))
  // A finished move is safe unless it hands over the last cell, and with it the game.
  const safe = state => moves(state).filter(move => {
    const next = after(state, move)
    return winner(next) === null ? winsNow(next).length === 0 : winner(next) === turn(state)
  })
  const seen = { won: 0, defended: 0, firstMoveWouldFail: 0 }
  for (const state of volleyPositions(7, 9).filter(state => winner(state) === null)) {
    const [wins, holds] = [winsNow(state), safe(state)]
    const wanted = wins.length > 0 ? wins : holds
    // Skip positions where no move, or every move, will do. The search is the slow part.
    if (wanted.length === 0 || wanted.length === moves(state).length) continue
    const choice = await quick(state)
    const move = Number(choice.data)
    assert.equal(choice.seat, turn(state))
    assert.ok(wanted.includes(move), "cell " + move + " at " + state + ", expected one of " + wanted)
    seen[wins.length > 0 ? "won" : "defended"]++
    if (!wanted.includes(moves(state)[0])) seen.firstMoveWouldFail++
  }
  t.diagnostic(JSON.stringify(seen))
  // The positions exercise both rules, and a player that takes the first legal move breaks them.
  assert.ok(seen.won > 0 && seen.defended > 0 && seen.firstMoveWouldFail > 0)

  // The shipped interpreter chooses the same moves, well inside the ten seconds src/engine.ts allows.
  const opening = oracles.volley.initial
  for (const state of [opening, after(opening, 12), after(after(opening, 12), 10)]) {
    const start = performance.now()
    assert.deepEqual(await run(chooseMove(games.volley, hex(state))), await quick(state))
    const elapsed = performance.now() - start
    t.diagnostic("Volley move in " + Math.round(elapsed) + " ms")
    assert.ok(elapsed < 10_000)
  }
})

test("a reply that uses a byte never seen before is not missed", async () => {
  // Move 1 looks as good as move 2 until the other seat answers it with 200 and wins.
  const trap = tableGame([[0, 0, 1, 1], [0, 0, 2, 2], [1, 1, 200, 3], [1, 1, 1, 4], [2, 1, 1, 4]], { 3: 2, 4: 3 })
  const choice = await run(chooseMove(trap, "0x00"))
  assert.deepEqual({ seat: choice.seat, data: choice.data }, { seat: 0, data: "0x02" })
  // Without the winning reply both moves draw, and the lower byte is played.
  const level = tableGame([[0, 0, 1, 1], [0, 0, 2, 2], [1, 1, 1, 4], [2, 1, 1, 4]], { 4: 3 })
  assert.equal((await run(chooseMove(level, "0x00"))).data, "0x01")
})

test("a seat that moves twice in a row is still played for itself", async () => {
  // After move 2 seat 0 moves again and wins. After move 1 seat 1 moves and draws.
  const again = tableGame([[0, 0, 1, 1], [0, 0, 2, 2], [1, 1, 1, 4], [2, 0, 5, 3], [2, 0, 6, 1]], { 3: 1, 4: 3 })
  const choice = await run(chooseMove(again, "0x00"))
  assert.deepEqual({ seat: choice.seat, data: choice.data }, { seat: 0, data: "0x02" })
})

test("positions the computer cannot play are refused by name, and a broken module is not a refusal", async () => {
  const start = "0x00"
  assert.equal(await reasonOf(chooseMove(games.takeaway, "0x0001")), "finished")
  assert.equal(await reasonOf(chooseMove(tableGame([[0, 0, 1, 1], [0, 1, 1, 1]], {}), start)), "both-seats")
  // The same row, but the module wants two bytes.
  const long = tableGame([[0, 0, 1, 1]], {}, 2)
  assert.equal(await run(stateAfter(long, { state: start, seat: 0, data: "0x0100" })), "0x01")
  assert.equal(await reasonOf(chooseMove(long, start)), "no-one-byte-move")
  assert.deepEqual(await run(legalMoves(long, start)), [])
  for (const search of [chooseMove, legalMoves]) assert.equal(await reasonOf(search({ runtime: "0x00" }, start)), "module")
})

test("an interpreter that fails during the search is reported, not read as an illegal move", async () => {
  const failing = Layer.succeed(GameRuntime, GameRuntime.of({
    run: (_module, operation) => operation === 2 ? Effect.succeed(Uint8Array.of(0))
      : Effect.fail(new InvalidGameCall({ method: "step", reason: "unavailable" }))
  }))
  for (const search of [chooseMove, legalMoves]) {
    const failure = await Effect.runPromise(Effect.provide(Effect.flip(search(games.lines, hex(oracles.lines.initial))), failing))
    assert.equal(failure.reason, "unavailable")
  }
})

test("the work limit holds, a shorter search is still legal, and the same position gives the same move", async () => {
  const start = await run(stateAfter(games.lines))
  const legal = (await run(legalMoves(games.lines, start))).map(move => move.data)
  let depth = -1
  for (const limit of [0, 600, 5000, MAX_WORK]) {
    const choice = await run(chooseMove(games.lines, start, limit))
    assert.deepEqual(await run(chooseMove(games.lines, start, limit)), choice)
    assert.ok(legal.includes(choice.data))
    // Finding the legal moves of both seats is always paid for, even past the limit.
    assert.ok(choice.work <= Math.max(limit, 513), choice.work + " calls for a limit of " + limit)
    assert.ok(choice.depth >= depth)
    depth = choice.depth
  }
  assert.ok(depth >= 2)
})

test("an agent lists the legal moves and plays the computer at a practice table", async () => {
  for (const name of ["ARCADE_PUBLIC_NETWORK", "ARCADE_RELAY_URL"]) delete process.env[name]
  const directory = await mkdtemp(join(tmpdir(), "arcade-opponent-test-"))
  const host = await openHost(directory)
  try {
    const listed = await host.call("games/list", {})
    const game = listed.find(row => row.name === "Takeaway").id
    const at = { game, table: "solo" }
    const asked = await host.run("return done(await ctx.call('practice/moves'," + JSON.stringify(at) + "))")
    assert.deepEqual(asked, { turn: 0, result: 0, moves: ["0x01", "0x02", "0x03"].map(move => ({ seat: 0, move })) })

    // Take three every time. The computer leaves a multiple of four and takes the last one.
    let turn = 0
    let reply
    while (!reply?.result) {
      const { moves } = await host.call("practice/moves", at)
      assert.equal(await host.call("practice/play", { ...at, turn, seat: 0, move: moves.at(-1).move }), "Recorded.")
      reply = await host.call("practice/reply", { ...at, turn: turn + 1 })
      assert.equal(reply.seat, 1)
      assert.equal(Number.parseInt(reply.state.slice(2, 4), 16) % 4, 0)
      // A repeated request returns the recorded move and does not play for the other seat.
      assert.deepEqual(await host.call("practice/reply", { ...at, turn: turn + 1 }), reply)
      assert.deepEqual(await host.call("practice/observe", at), { state: reply.state, turn: turn + 2, result: reply.result })
      turn += 2
    }
    assert.equal(reply.result, 2)
    assert.deepEqual(await host.call("practice/moves", at), { turn, result: 2, moves: [] })
    await assert.rejects(host.call("practice/reply", { ...at, turn }), /The game is over/)

    const other = { game, table: "other" }
    for (const stale of [1, -1, 0.5, undefined]) {
      await assert.rejects(host.call("practice/reply", { ...other, turn: stale }), /The table has moved on/)
    }
    // Seat 0 took two here. The computer would take one, so its answer must not replace the recorded move.
    await host.call("practice/play", { ...other, turn: 0, seat: 0, move: "0x02" })
    await assert.rejects(host.call("practice/reply", { ...other, turn: 0 }), /The table has moved on/)
    assert.deepEqual(await host.call("practice/observe", other), { state: "0x0b01", turn: 1, result: 0 })
  } finally {
    await host.close()
  }
})

/** The browser's store on the real rules, without a DOM. `choose` replaces the computer, `saved` is its storage. */
function browser({ choose, saved = new Map() } = {}) {
  const engine = {
    initial: game => run(stateAfter(games[game])),
    step: (game, state, seat, data) => run(stateAfter(games[game], { state, seat, data }))
      .then(next => ({ ok: true, state: next }), () => ({ ok: false, reason: "refused" })),
    result: (game, state) => run(resultOf(games[game], state)),
    choose: choose ?? (async (game, state) => {
      const { seat, data } = await run(chooseMove(games[game], state))
      return { seat, moveData: data }
    })
  }
  const port = { engine, lobbies: { list: async () => [] }, matches: {}, agent: { games: async () => [], endpoint: async () => null } }
  const platform = {
    readStorage: key => saved.get(key) ?? null,
    writeStorage: (key, value) => value === null ? saved.delete(key) : saved.set(key, value),
    applyTheme() {}, async copyText() {}
  }
  const store = new ArcadeStore(port, platform)
  const until = async ready => {
    for (let view = store.snapshot(); ; view = await store.turn(SYNC, view.rev)) if (ready(view.table)) return view.table
  }
  return { store, saved, until, port, record: () => JSON.parse(saved.get("arcade.practice.v1") ?? "null") }
}

test("one player beats or loses to the computer in the browser store, and a reload resumes the table", async () => {
  const { store, saved, until, record } = browser()
  const seen = []
  store.dispatch({ ...SYNC, kind: "play-computer", game: "takeaway" })
  let table = await until(table => table?.phase === "playing")
  assert.equal(table.status, "Your move. You hold seat 0.")
  assert.deepEqual([table.mode, table.seat, table.computer], ["practice", null, 1])
  store.dispatch({ ...SYNC, kind: "play-move", move: 3 })
  table = await until(table => {
    if (table.moves.length === 1) seen.push([table.options.length, table.status])
    return table.moves.length === 2 && table.options.length > 0
  })
  // While the computer thinks there is nothing to press, so the player cannot move for it.
  assert.ok(seen.some(([, status]) => status === "The computer is choosing a move."))
  assert.ok(seen.every(([options]) => options === 0))
  assert.deepEqual(table.moves.map(move => [move.seat, move.label]), [[0, "Took 3"], [1, "Took 2"]])
  assert.equal(table.remaining, 8)
  assert.deepEqual(record(), { game: "takeaway", moves: [{ seat: 0, moveData: "0x03" }, { seat: 1, moveData: "0x02" }], computer: 1 })

  // The page closed right after the player's next move. The computer answers when the table opens again.
  const cut = { ...record(), moves: [...record().moves, { seat: 0, moveData: "0x03" }] }
  const reopened = browser({ saved: new Map([["arcade.practice.v1", JSON.stringify(cut)]]) })
  await reopened.store.start()
  table = await reopened.until(table => table?.moves.length === 4 && table.options.length > 0)
  assert.equal(table.remaining, 4)
  await reopened.store.playMove(1)
  table = reopened.store.snapshot().table
  assert.deepEqual([table.phase, table.status, table.remaining], ["finished", "The computer wins.", 0])

  // Restart keeps the computer. Perfect play by seat 0 wins from 13.
  reopened.store.dispatch({ ...SYNC, kind: "restart-practice" })
  table = await reopened.until(table => table.phase === "playing" && table.moves.length === 0)
  assert.equal(table.computer, 1)
  for (let moves = 0; moves < 13 && table.phase === "playing"; moves += 2) {
    await reopened.store.playMove(table.remaining % 4)
    table = reopened.store.snapshot().table
  }
  assert.equal(table.status, "You win.")
  assert.ok(saved.size > 0)
})

test("practice for both seats is unchanged, and an old record still opens that way", async () => {
  const old = JSON.stringify({ game: "takeaway", moves: [{ seat: 0, moveData: "0x03" }] })
  const { store, saved, until } = browser({ saved: new Map([["arcade.practice.v1", old]]),
    choose: () => assert.fail("The computer must not play here.") })
  await store.start()
  let table = await until(table => table?.phase === "playing")
  assert.equal(saved.get("arcade.practice.v1"), old)
  assert.deepEqual([table.computer, table.status, table.options.length], [null, "Seat 1 to move.", 3])
  await store.playMove(2)
  table = store.snapshot().table
  assert.deepEqual([table.status, table.moves.length], ["Seat 0 to move.", 2])
  assert.equal(saved.get("arcade.practice.v1"),
    JSON.stringify({ game: "takeaway", moves: [{ seat: 0, moveData: "0x03" }, { seat: 1, moveData: "0x02" }] }))
})

test("a table left while the computer thinks gets no move, and a wrong answer never reaches the board", async () => {
  let answer
  const left = browser({ choose: () => new Promise(resolve => { answer = resolve }) })
  await left.store.startPractice("takeaway", [], 1)
  const move = left.store.playMove(1)
  await left.until(table => table.status === "The computer is choosing a move.")
  await left.store.playMove(1)
  assert.equal(left.store.snapshot().table.moves.length, 1)
  left.store.dispatch({ ...SYNC, kind: "leave-table" })
  answer({ seat: 1, moveData: "0x03" })
  await move
  assert.deepEqual([left.store.snapshot().table, left.record()], [null, null])

  // The rules, not the computer, decide what is legal.
  for (const [reply, error] of [
    [{ seat: 1, moveData: "0x07" }, /The engine rejected that move/],
    [{ seat: 0, moveData: "0x01" }, /The computer could not move/]
  ]) {
    const { store } = browser({ choose: async () => reply })
    await store.startPractice("takeaway", [], 1)
    await store.playMove(1)
    // The seat stays the computer's, so the player cannot take its turn either.
    await store.playMove(1)
    const { table } = store.snapshot()
    assert.match(table.error, error)
    assert.deepEqual([table.moves.length, table.remaining, table.options], [1, 12, []])
  }

  // The computer also plays Volley. It answers in the row the player chose.
  const volley = browser()
  await volley.store.startPractice("volley", [], 1)
  await volley.store.playMove(12)
  const { table } = volley.store.snapshot()
  assert.deepEqual([table.error, table.computer, table.moves.map(move => move.seat), table.status],
    [null, 1, [0, 1], "Your move. You hold seat 0."])
  assert.equal(Math.floor(volley.record().moves[1].moveData / 5), 2)

  // A runtime without a computer player keeps ordinary practice.
  const without = browser()
  delete without.port.engine.choose
  without.store.dispatch({ ...SYNC, kind: "play-computer", game: "lines" })
  assert.deepEqual([without.store.snapshot().table, without.store.snapshot().notice], [null, "This arcade has no computer player."])
})
