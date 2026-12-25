import assert from "node:assert/strict"
import { test } from "node:test"
import { createEVM } from "@ethereumjs/evm"
import { compile, creation, request, Unsupported } from "./aot.mjs"
import { abis, chain, encode, encodeAbiParameters, evidence, hex, keccak256, modules, pack, play, reason, settlement, signMove, unhex, wasmi } from "./harness.mjs"
import { accounts, arcade, matches } from "./table.mjs"
import { gameModule, makePrng, op } from "./runtime.mjs"
import { fixture, original } from "./original.mjs"

const EMPTY = new Uint8Array(0)
const reasons = { 2: "input", 3: "rejected", 4: "trap", 5: "output" }
const evm = await createEVM()

async function referee(code, operation, state, seat, move, gasLimit = 1_000_000n) {
  const out = await evm.runCode({ code, data: request(operation, state, seat, move), gasLimit })
  if (!out.exceptionError) return { ok: true, output: hex(out.returnValue) }
  return { ok: false, reason: out.returnValue.length === 1 ? reasons[out.returnValue[0]] : "trap" }
}
const reference = (module, ...call) => {
  const out = wasmi(module, ...call)
  return out.ok ? { ok: true, output: hex(out.output) } : { ok: false, reason: out.reason }
}
/** Compares one call and returns whether it was accepted. */
async function same(module, code, ...call) {
  const expected = reference(module, ...call)
  assert.deepEqual(await referee(code, ...call), expected, JSON.stringify(call.map(value => value instanceof Uint8Array ? hex(value) : value)))
  return expected.ok
}

// ------------------------------------------------------------------- compiler

test("Takeaway: every state, seat and move agrees with wasmi", async () => {
  const module = modules.takeaway
  const { code } = compile(module)
  let calls = 0, accepted = 0
  await same(module, code, 0, EMPTY, 0, EMPTY)
  for (let left = 0; left <= 15; left++) for (let next = 0; next <= 2; next++) {
    const state = Uint8Array.of(left, next)
    accepted += await same(module, code, 2, state, 0, EMPTY); calls++
    for (let seat = 0; seat <= 3; seat++) for (let take = 0; take <= 5; take++) {
      accepted += await same(module, code, 1, state, seat, Uint8Array.of(take)); calls++
    }
  }
  assert.ok(accepted > 60 && accepted < calls, `${accepted} of ${calls}`)
})

test("Lines: all 19,683 boards, and every move from every reachable board, agree with wasmi", async () => {
  const module = modules.lines
  const { code } = compile(module)
  await same(module, code, 0, EMPTY, 0, EMPTY)
  let accepted = 0
  for (let n = 0; n < 3 ** 9; n++) {
    const board = Uint8Array.from({ length: 9 }, (_, cell) => Math.floor(n / 3 ** cell) % 3)
    accepted += await same(module, code, 2, board, 0, EMPTY)
  }
  assert.ok(accepted > 5478 && accepted < 19683)
  const seen = new Set([hex(new Uint8Array(9))])
  for (const board of seen) for (let cell = 0; cell <= 9; cell++) for (const seat of [0, 1]) {
    const state = unhex(board)
    await same(module, code, 1, state, seat, Uint8Array.of(cell))
    const next = wasmi(module, 1, state, seat, Uint8Array.of(cell))
    if (next.ok) seen.add(hex(next.output))
  }
  assert.equal(seen.size, 5478)
})

test("wrong lengths and random bytes agree with wasmi", async () => {
  const prng = makePrng(4061)
  const bytes = length => Uint8Array.from({ length }, () => prng.range(4) ? prng.range(4) : prng.range(256))
  for (const module of Object.values(modules)) {
    const { code } = compile(module)
    for (const length of [0, 1, 2, 3, 8, 9, 10, 31, 32, 33, 4095, 4096]) for (const move of [0, 1, 2, 31, 32, 33, 1024]) {
      await same(module, code, 1, bytes(length), prng.range(3), bytes(move))
      await same(module, code, 2, bytes(length), 0, EMPTY)
    }
    // Above the limits the hosts never reach the module, and neither does the referee.
    for (const [state, move] of [[4097, 1], [9, 1025]]) assert.equal((await referee(code, 1, new Uint8Array(state), 0, new Uint8Array(move))).reason, "input")
    assert.equal((await referee(code, 3, new Uint8Array(9), 0, EMPTY)).reason, "input")
  }
})

/** step(): applies `body` to two i64 values from the move and writes the i64 result as the state. */
const load64 = offset => [...op.const(1024 + 4096), 0x29, 3, offset]
const binary = body => gameModule({ step: [...op.const(1024), ...body, 0x37, 3, 0, ...op.const(8)] })
const to32 = [0xa7], from32 = [0xad]

test("every integer operator agrees with wasmi on edge values", async () => {
  const cases = []
  for (let code = 0x45; code <= 0x4f; code++) cases.push([code, 32, code === 0x45 ? 1 : 2, 32])
  for (let code = 0x50; code <= 0x5a; code++) cases.push([code, 64, code === 0x50 ? 1 : 2, 32])
  for (let code = 0x67; code <= 0x78; code++) cases.push([code, 32, code <= 0x69 ? 1 : 2, 32])
  for (let code = 0x79; code <= 0x8a; code++) cases.push([code, 64, code <= 0x7b ? 1 : 2, 64])
  cases.push([0xa7, 64, 1, 32], [0xac, 32, 1, 64], [0xad, 32, 1, 64], [0xc0, 32, 1, 32], [0xc1, 32, 1, 32], [0xc2, 64, 1, 64], [0xc3, 64, 1, 64], [0xc4, 64, 1, 64])
  const edges = [0n, 1n, 2n, 7n, 31n, 32n, 33n, 63n, 64n, 127n, 128n, 255n, 0x7fffn, 0x8000n, 0x7fffffffn, 0x80000000n, 0xffffffffn, 0x100000000n, 0x7fffffffffffffffn, 0x8000000000000000n, 0xfffffffffffffffen, 0xffffffffffffffffn, 0x0123456789abcdefn]
  let traps = 0
  for (const [code, input, arity, output] of cases) {
    const operand = offset => [...load64(offset), ...(input === 32 ? to32 : [])]
    const module = binary([...operand(0), ...(arity === 2 ? operand(8) : []), code, ...(output === 32 ? from32 : [])])
    const compiled = compile(module).code
    for (const a of edges) for (const b of arity === 2 ? edges : [0n]) {
      const move = new Uint8Array(16)
      new DataView(move.buffer).setBigUint64(0, a, true)
      new DataView(move.buffer).setBigUint64(8, b, true)
      if (!await same(module, compiled, 1, Uint8Array.of(0), 0, move)) traps++
    }
  }
  assert.ok(traps > 100, "division by zero and overflow must trap")
})

test("every load and store agrees with wasmi, at every alignment and at the memory limit", async () => {
  const loads = [0x28, 0x29, 0x2c, 0x2d, 0x2e, 0x2f, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35]
  const stores = [0x36, 0x37, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e]
  const wide = new Set([0x29, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x37, 0x3c, 0x3d, 0x3e])
  const at = [...op.const(1024 + 4096), 0x28, 2, 16]            // an i32 address at move[16]
  const modules = [
    ...loads.map(code => binary([...at, code, 0, 3, ...(wide.has(code) ? [] : from32)])),
    ...stores.map(code => gameModule({ step: [...at, ...load64(0), ...(wide.has(code) ? [] : to32), code, 0, 3, ...op.const(40)] })),
  ]
  for (const module of modules) {
    // Full range: only here may the referee be compared above the default ceiling.
    const full = compile(module, { ceiling: 131072 }).code
    const tight = compile(module)
    for (const address of [1021, 1022, 1023, 1024, 1029, 1052, 1053, 5117, 131060, 131061, 131064, 131065, 131066, 131067, 131068, 131069, 131072, -1, -4]) {
      const move = Uint8Array.from({ length: 20 }, (_, index) => 0x81 + index * 5)
      new DataView(move.buffer).setInt32(16, address, true)
      const state = Uint8Array.from({ length: 48 }, (_, index) => 0xf0 - index)
      const accepted = await same(module, full, 1, state, 0, move)
      const bounded = await referee(tight.code, 1, state, 0, move)
      // The default ceiling may refuse more than wasmi. It may not answer differently.
      if (bounded.ok) assert.deepEqual(bounded, reference(module, 1, state, 0, move))
      else assert.ok(!accepted || address + 3 >= tight.ceiling - 8, String(address))
    }
  }
})

/** A random module body: nested blocks, bounded loops, br_if / br_table with values, select, calls, memory. */
function program(prng) {
  const locals = 6
  const value = depth => {
    if (depth <= 0) return prng.range(2) ? op.get(prng.range(3 + locals - 1)) : op.const(prng.pick([0, 1, 2, 3, 31, -1, 255, 0x7fffffff, -0x80000000]))
    const one = () => value(depth - 1)
    switch (prng.range(9)) {
      case 0: return [...one(), ...one(), ...one(), ...op.select]
      case 1: return [...one(), ...op.const(4095), 0x71, 0x2d, 0, ...[0x80, 0x08]] // load8 at 1024 + (x & 4095)
      case 2: return [...one(), ...op.ifElse(one(), one())]
      case 3: return [...one(), ...op.call(5)]
      case 4: return [0x02, 0x7f, ...one(), ...one(), ...one(), ...op.brIf(0), ...op.drop, 0x0b] // value unwinding
      case 5: return [...one(), 0x45]
      default: return [...one(), ...one(), prng.pick([0x6a, 0x6b, 0x6c, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x6d, 0x6e, 0x6f, 0x70])]
    }
  }
  const statement = (depth, labels) => {
    const inner = extra => Array.from({ length: 1 + prng.range(3) }, () => statement(depth - 1, labels + extra)).flat()
    switch (depth <= 0 ? prng.range(2) : prng.range(7)) {
      case 0: return [...value(2), ...op.set(prng.range(3 + locals - 1))]
      case 1: return [...value(1), ...op.const(4095), 0x71, ...value(1), 0x3a, 0, 0x80, 0x08]
      case 2: return op.block([...inner(1), ...value(1), ...op.brIf(prng.range(labels + 1)), ...inner(1)])
      case 3: return [...value(1), ...op.if(inner(1))]
      case 4: return [...op.block([...op.block([...op.block([...value(1), 0x0e, 2, 0, 1, 2]), ...inner(2), ...op.br(1)]), ...inner(1)])]
      case 5: { // up to 4 turns, counted in the last local, which nothing else writes
        const counter = 3 + locals - 1
        return [...op.const(4), ...op.set(counter), ...op.loop([...Array.from({ length: 2 }, () => statement(0, 0)).flat(), ...op.get(counter), ...op.const(1), ...op.sub, ...op.tee(counter), ...op.brIf(0)])]
      }
      default: return [...value(1), ...op.if([...value(1), ...op.return, ...op.drop, ...op.unreachable])]
    }
  }
  const body = Array.from({ length: 4 }, () => statement(3, 0)).flat()
  return gameModule({ locals, helper: [...op.get(0), ...op.const(3), 0x6c, ...op.get(0), 0x73], step: [...body, ...op.const(32)] })
}

test("1,000 random programs agree with wasmi, traps included", async () => {
  const prng = makePrng(1)
  const seen = {}
  for (let n = 0; n < 1000; n++) {
    const module = program(prng)
    if (reference(module, 0, EMPTY, 0, EMPTY).reason === "module") throw new Error("the generator made an invalid module, program " + n)
    const { code } = compile(module)
    for (let round = 0; round < 3; round++) {
      const state = Uint8Array.from({ length: prng.range(60) }, () => prng.range(256))
      const call = [1, state, prng.range(2), Uint8Array.of(prng.range(256))]
      await same(module, code, ...call)
      const out = reference(module, ...call)
      seen[out.ok ? "ok" : out.reason] = (seen[out.ok ? "ok" : out.reason] ?? 0) + 1
    }
  }
  assert.ok(seen.ok > 500 && seen.trap > 20, JSON.stringify(seen))
})

test("a call that wasmi stops for fuel does not succeed", async () => {
  const spin = gameModule({ locals: 1, step: [
    ...op.const(1024 + 4096), 0x28, 2, 0, ...op.set(3),
    ...op.loop([...op.get(3), ...op.const(1), ...op.sub, ...op.tee(3), ...op.brIf(0)]), ...op.const(1)] })
  const { code } = compile(spin)
  const outcome = async turns => {
    const move = new Uint8Array(4); new DataView(move.buffer).setUint32(0, turns, true)
    return [reference(spin, 1, Uint8Array.of(0), 0, move).ok, (await referee(code, 1, Uint8Array.of(0), 0, move)).ok]
  }
  assert.deepEqual(await outcome(1000), [true, true])
  assert.deepEqual(await outcome(499_996), [true, false])       // refused here, so the hub path remains
  assert.deepEqual(await outcome(499_997), [false, false])
  // The margin: a turn of this loop costs 2 fuel and 44 gas, and both budgets are 1,000,000.
  assert.deepEqual(await outcome(22_000), [true, true])
  assert.deepEqual(await outcome(23_000), [true, false])
})

test("the comparison detects a miscompiled operator", async () => {
  const { code } = compile(modules.lines)
  let caught = 0, tried = 0
  for (let at = 0, last = -1; at < code.length; at++) {
    if (code[at] >= 0x60 && code[at] <= 0x7f) { at += code[at] - 0x5f; continue }
    if (![0x10, 0x11, 0x14, 0x15, 0x01, 0x03].includes(code[at]) || at - last < 60) continue // LT GT EQ ISZERO ADD SUB
    last = at
    const broken = Uint8Array.from(code)
    broken[at] = { 0x10: 0x11, 0x11: 0x10, 0x14: 0x10, 0x15: 0x19, 0x01: 0x03, 0x03: 0x01 }[code[at]]
    tried++
    const states = ["0x000000000000000000", "0x110000000000000000", "0x010101020200000000", "0x010102020201010201", "0x010002000000000000", "0x0102"]
    let differs = false
    for (const state of states.map(unhex)) for (const [operation, seat, move] of [[2, 0, []], [1, 0, [8]], [1, 1, [3]], [1, 0, [0]], [1, 0, [9]], [1, 2, [8]], [1, 0, [8, 8]]]) {
      const call = [operation, state, seat, Uint8Array.from(move)]
      if (JSON.stringify(await referee(broken, ...call)) !== JSON.stringify(reference(modules.lines, ...call))) { differs = true; break }
    }
    caught += differs
  }
  assert.ok(tried >= 15 && caught / tried > 0.7, `${caught} of ${tried}`)
})

test("compilation is deterministic and refuses what it cannot translate", () => {
  for (const module of Object.values(modules)) assert.deepEqual(compile(module), compile(Uint8Array.from(module)))
  assert.throws(() => compile(gameModule({ helper: [...op.get(0), ...op.call(5)] })), Unsupported) // recursion
  assert.throws(() => compile(gameModule({ step: [0x43, 0, 0, 0, 0, 0xa8] })), Unsupported)        // f32
  assert.throws(() => compile(gameModule({ memory: [1, 2, 3] })), Unsupported)
  assert.throws(() => compile(modules.lines.slice(0, 200)), Unsupported)
})

// ------------------------------------------------- the same statement as the SP1 proof

test("replaying the committed client signature gives the 160 public bytes of the committed SP1 proof", async () => {
  const f = fixture()
  const net = await chain(100)
  await net.fund(accounts.deployer)
  const side = await net.deploy(accounts.deployer, settlement.creation, settlement.abi, [f.lobby, 1n, 1n])
  const ref = await net.deploy(accounts.deployer, hex(creation(compile(f.module).code)))
  const initial = keccak256(wasmi(f.module, 0, EMPTY, 0, EMPTY).output)
  const args = stream => [f.lobby, f.claim.openingHash, f.seats, initial, ref.address, stream]
  const [head, count, stateHash, result] = await net.call(side.address, settlement.abi, "replay", args(f.stream))
  const bytes = encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }, { type: "bytes32" }, { type: "uint8" }], [f.claim.openingHash, head, count, stateHash, result])
  assert.equal(bytes, f.committed)
  // One flipped signature bit, and the same signature under another lobby, are refused.
  const flipped = f.stream.slice(0, -1) + (Number.parseInt(f.stream.at(-1), 16) ^ 1).toString(16)
  await assert.rejects(net.call(side.address, settlement.abi, "replay", args(flipped)), /WrongSigner\(1\)/)
  await assert.rejects(net.call(side.address, settlement.abi, "replay", [f.hub, ...args(f.stream).slice(1)]), /WrongSigner\(1\)/)
})

test("the original Zk path accepts the real proof from the hub and refuses the winner who holds it", async () => {
  const { f, settle } = await original()
  const winner = await settle(f.seats[0])
  assert.equal(reason(abis.lobby, winner.output), "NotHub")
  assert.equal((await settle(f.hub, f.proof.slice(0, -2) + (f.proof.endsWith("00") ? "01" : "00"))).ok, false)
  assert.equal((await settle(f.hub)).ok, true)
})

// ------------------------------------------------------------------- settlement

test("a hub that never settles: the lobby records nothing, the player's claim records the winner", async () => {
  const table = await arcade()
  for (const name of ["lines", "takeaway"]) {
    const { id, opening } = await table.open(name)
    const match = await play(opening, modules[name], matches[name][5])
    assert.equal((await table.hubSettle(table.seats[0], id, match)).reason, "NotHub")
    const claim = await table.claim(table.seats[0], id, name, pack(match.events))
    assert.equal(claim.reason, null)
    const [recorded, early] = await table.outcome(id)
    assert.deepEqual([recorded.result, recorded.count, recorded.head, recorded.stateHash, early], [match.result, 5n, match.head, match.stateHash, false])
    // The lobby and its refund are untouched, and a claim cannot be replaced.
    assert.equal((await table.claim(table.seats[1], id, name, pack(match.events))).reason, "AlreadyClaimed")
    const refund = encode(abis.lobby, "refundExpired", [id])
    assert.equal((await table.net.send(table.seats[0], table.lobby.address, refund)).ok, false)
    table.net.warp(table.net.time + 7201)
    assert.equal((await table.net.send(table.seats[0], table.lobby.address, refund)).ok, true)
    assert.equal((await table.outcome(id))[1], true)
  }
})

test("every match length records what wasmi derives, and the hub path still works beside it", async () => {
  const table = await arcade()
  for (const [name, games] of Object.entries(matches)) for (const moves of Object.values(games)) {
    const { id, opening } = await table.open(name)
    const match = await play(opening, modules[name], moves)
    assert.notEqual(match.result, 0)
    assert.equal((await table.claim(accounts.watcher, id, name, pack(match.events))).reason, null)
    assert.equal((await table.outcome(id))[0].result, match.result)
    assert.equal((await table.hubSettle(accounts.hub, id, match)).ok, true)
  }
})

test("streams that wasmi or a signature does not support are refused", async () => {
  const table = await arcade()
  const { id, opening } = await table.open("lines")
  const match = await play(opening, modules.lines, matches.lines[5])
  const claim = events => table.claim(table.seats[0], id, "lines", typeof events === "string" ? events : pack(events))
  const { events } = match
  assert.equal((await claim("0x")).reason, "NotTerminal")
  assert.equal((await claim(events.slice(0, 4))).reason, "NotTerminal")
  assert.equal((await claim(pack(events).slice(0, -2))).reason, "BadStream")
  assert.equal((await claim(pack(events) + "00")).reason, "MoveAfterEnd(6)")
  assert.equal((await claim(events.slice(1))).reason, "IllegalMove(1)")
  assert.equal((await claim([events[0], events[2], events[1]])).reason, "IllegalMove(2)")
  // A legal move the seat never signed, and a move signed by the other seat.
  assert.equal((await claim([events[0], { ...events[1], data: "0x05" }])).reason, "WrongSigner(2)")
  const forged = await signMove({ ...opening, keys: [1, 1] }, { turn: 2, previous: events[0].head, seat: 1, data: "0x03", stateHash: events[1].stateHash, result: 0 })
  assert.equal((await claim([events[0], forged])).reason, "WrongSigner(2)")
  // A signed false result: seat 0 signs that its first move already won.
  const lie = await signMove(opening, { ...events[0], result: 1 })
  assert.equal((await claim([lie])).reason, "WrongSigner(1)")
  assert.equal((await claim([{ ...events[0], parity: events[0].parity ^ 1 }, ...events.slice(1)])).reason, "WrongSigner(1)")
  // Another match, another game's referee, and a game opened without these terms.
  const second = await table.open("lines")
  assert.equal((await table.claim(table.seats[0], second.id, "lines", pack(events))).reason, "WrongSigner(1)")
  assert.equal((await table.claim(table.seats[0], id, "takeaway", pack(events))).reason, "WrongTerms")
  const today = await table.open("lines", { terms: false })
  assert.equal((await table.claim(table.seats[0], today.id, "lines", pack(events))).reason, "WrongTerms")
  assert.equal((await table.claim(table.seats[0], 99n, "lines", pack(events))).reason, "NotOpened")
  // After all that the honest stream is accepted, until the claim period ends.
  table.net.warp(table.net.time + 7200 + 86_400 + 1)
  assert.equal((await claim(events)).reason, "ClaimClosed")
  table.net.warp(table.net.time - 1)
  assert.equal((await claim(events)).reason, null)
})

test("taking back a move: the cheater's stream is accepted, contested and forfeited", async () => {
  const table = await arcade()
  // Seat 0 missed a win at turn 5, played on and lost. Later it signs the winning move instead.
  const { id, opening } = await table.open("lines")
  const prefix = await play(opening, modules.lines, [[0, 0], [1, 3], [0, 1], [1, 4]])
  const honest = await play(opening, modules.lines, [[0, 8], [1, 5]], prefix)
  const cheat = await play(opening, modules.lines, [[0, 2]], prefix)
  assert.deepEqual([honest.result, cheat.result], [2, 1])
  assert.equal((await table.claim(table.seats[0], id, "lines", pack(cheat.events))).reason, null)
  assert.equal((await table.outcome(id))[0].result, 1)

  const [mine, theirs] = [honest.events[4], cheat.events[4]]
  const args = (a, b, seat = 0, turn = 5n) => [id, seat, turn, prefix.head, evidence(a), evidence(b)]
  // An honest seat cannot be framed: one move twice, moves at different turns, or a forged signature.
  assert.equal((await table.contest(table.seats[0], args(mine, mine))).reason, "NotEquivocation")
  assert.equal((await table.contest(table.seats[0], args(honest.events[5], honest.events[3], 1, 6n))).reason, "WrongSigner(6)")
  assert.equal((await table.contest(table.seats[0], args(mine, theirs, 1))).reason, "WrongSigner(5)")
  assert.equal((await table.contest(accounts.watcher, args(mine, theirs))).reason, null)
  const [recorded] = await table.outcome(id)
  assert.deepEqual([recorded.result, recorded.equivocated], [2, 1])
  assert.equal((await table.contest(accounts.watcher, args(mine, theirs))).reason, "NotEquivocation")
  table.net.warp(table.net.time + 3601)
  assert.equal((await table.contest(accounts.watcher, args(mine, theirs))).reason, "Final")
  assert.equal((await table.outcome(id))[1], true)
})

test("known limit: an uncontested take-back becomes final", async () => {
  const table = await arcade()
  const { id, opening } = await table.open("lines")
  const prefix = await play(opening, modules.lines, [[0, 0], [1, 3], [0, 1], [1, 4]])
  const cheat = await play(opening, modules.lines, [[0, 2]], prefix)
  await table.claim(table.seats[0], id, "lines", pack(cheat.events))
  table.net.warp(table.net.time + 3601)
  const [recorded, isFinal] = await table.outcome(id)
  assert.deepEqual([recorded.result, isFinal], [1, true])
})
