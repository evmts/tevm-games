import proveGame, { ProveGame } from "../.smithers/flows/prove-game/flow.ts"
import { proveTerminalMatch } from "./prove.mjs"
import { localNetwork } from "./network.mjs"
import { nodeGameLayer } from "./runtime.mjs"
import submitMove, { SubmitMove } from "../.smithers/flows/submit-move/flow.ts"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, readFile } from "node:fs/promises"
import { hostname } from "node:os"
import { extname, isAbsolute, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect, Exit, Layer, Logger, ManagedRuntime, Option } from "effect"
import { publishGame } from "../network/agent.vibe"
import { MAX_SINGLE_TX_GAME_BYTES } from "../network/abi.ts"
import { parseWire } from "../network/wire.vibe"
import { AbiCodec } from "@tevm/effect"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Interpreter } from "@smthrs/flow"
import { NodeRuntime } from "@smthrs/platform-node"
import { QuickJsRunner, Script } from "@smthrs/chain"
import createGame, { RegisterGame } from "../.smithers/flows/create-game/flow.ts"
import playGame, { RecordMove } from "../.smithers/flows/play-game/flow.ts"
import { resultOf, stateAfter } from "../channel/Rules.vibe"
import { chooseMove, legalMoves } from "../src/opponent.vibe"

// Protocol limits shared by every host: module, state and move sizes in bytes.
export const MAX_MODULE = 65536
export const MAX_MOVE = 1024
// A script may carry one whole module as hex (2 characters per byte) plus its own source.
export const MAX_SCRIPT = 2 * MAX_MODULE + 16384
const WASM_MAGIC = "0x0061736d01000000"

// The node host runs game modules in the same pinned interpreter as the browser and the Worker.
export const gameLayer = nodeGameLayer
const vmLayer = Layer.provideMerge(gameLayer, VoltaireAbiCodecLive)
const builtins = JSON.parse(await readFile(new URL("../generated/games.json", import.meta.url)))
const digest = (...values) => createHash("sha256").update(JSON.stringify(values)).digest("hex")
const moduleOf = game => typeof game === "string" ? game : game.runtime
const titled = key => key.slice(0, 1).toUpperCase() + key.slice(1)

export const guide = `A game is one WebAssembly module, written in Zig. It has no imports, exactly 2 pages
of memory. The interpreter accepts ${MAX_MODULE} bytes and a single Base publication fits ${MAX_SINGLE_TX_GAME_BYTES} bytes. Every call runs in a fresh instance with a fixed fuel budget, so the
module must be deterministic and keep nothing between calls. It exports five functions, all i32:

  game_abi() -> 1
  game_buffer() -> pointer to a ${4096 + MAX_MOVE}-byte workspace
  game_initial() -> writes the initial state at buffer[0..], returns its length
  game_step(stateLen, seat, moveLen) -> reads the state at buffer[0..stateLen] and the move at
    buffer[4096..4096+moveLen], writes the next state at buffer[0..], returns its length
  game_result(stateLen) -> 0 running, 1 seat 0 won, 2 seat 1 won, 3 draw

A negative return refuses the call. States are at most 4096 bytes and moves at most ${MAX_MOVE}. Seats are 0 and 1.

Example game.zig (take 1 to 3 pieces from a pile of 7; the seat that takes the last piece wins):

  var buffer: [${4096 + MAX_MOVE}]u8 = undefined;
  export fn game_abi() i32 { return 1; }
  export fn game_buffer() i32 { return @intCast(@intFromPtr(&buffer)); }
  export fn game_initial() i32 { buffer[0] = 7; buffer[1] = 0; return 2; }
  export fn game_step(state_len: i32, seat: i32, move_len: i32) i32 {
      if (state_len != 2 or move_len != 1 or buffer[1] > 1) return -1;
      const pile = buffer[0];
      const take = buffer[4096];
      if (pile == 0 or seat != buffer[1] or take == 0 or take > 3 or take > pile) return -1;
      buffer[0] = pile - take;
      buffer[1] = 1 - buffer[1];
      return 2;
  }
  export fn game_result(state_len: i32) i32 {
      if (state_len != 2 or buffer[1] > 1) return -1;
      return if (buffer[0] != 0) 0 else 2 - @as(i32, buffer[1]);
  }

Build it:

  zig build-exe game.zig -target wasm32-freestanding -mcpu=mvp -O ReleaseSmall -fno-entry -fstrip \\
    --export=game_abi --export=game_buffer --export=game_initial --export=game_step --export=game_result \\
    --export-memory --stack 16384 --initial-memory=131072 --max-memory=131072 -femit-bin=game.wasm

Register it from an app connection with
  await ctx.call("games/create", {name, description, path: "/absolute/path/game.wasm"})
or pass the module in "runtime" instead of "path", as "0x" followed by lower-case hex. The call returns the game ID.
The same module always has the same ID. Then read the table with practice/observe and play it with practice/play. A
move is also "0x" followed by lower-case hex, two digits per byte. To take 3 pieces as the opening move:
  await ctx.call("practice/play", {game, table: "local", turn: 0, seat: 0, move: "0x03"})
practice/moves lists every legal one-byte move, and practice/reply {game, table, turn} lets the computer play the
seat to move. Both work for any game whose moves are one byte and whose seats take turns. The game adds nothing for them.
Add "--game=<id>" to the MCP server arguments for a connection that can only see and play that one game.

A game may carry its own board. The board is a second module, the view, stored inside game.wasm in the custom
section "tevm.view.v1". The view is presentation only: rules, signatures and proofs never read it, and a view that
fails leaves the default board. The game ID is the hash of the complete game.wasm, so the board ships with the rules.

The view exports the same five functions. The host calls game_step(stateLen, 0, 0) with the latest state and no
move. The view returns 0 to 128 records of 8 bytes: [shape, x, y, width, height, palette, seat, move].
  shape: 0 rectangle, 1 ellipse. x, y, width, height: 0..255 across the board.
  palette: 0 board, 1 line, 2 seat 0, 3 seat 1, 4 accent.
  seat: 0 or 1 makes the shape a control that plays the one-byte move for that seat; 255 is not a control.

Use three files: rules.zig (the game above), board.zig (the view) and game.wasm (what you register). Copy the SDK
next to them:

  cp ${decodeURIComponent(new URL("../games/", import.meta.url).pathname)}{abi,view}.zig .

Example board.zig for the game above:

  const abi = @import("abi.zig");
  const view = @import("view.zig");
  pub fn draw(state: []const u8, scene: *view.Scene) abi.Reject!void {
      if (state.len != 2 or state[0] > 7 or state[1] > 1) return error.BadState;
      const seat: u1 = @intCast(state[1]);
      const colour: view.Palette = if (seat == 0) .seat0 else .seat1;
      scene.rect(0, 0, 255, 255, .board, null);
      var piece: u8 = 0;
      while (piece < state[0]) : (piece += 1) scene.circle(32 + 32 * piece, 90, 12, .line, null);
      var take: u8 = 1;
      while (take <= 3 and take <= state[0]) : (take += 1) {
          scene.rect(take * 64 - 40, 180, 48, 40, colour, .{ .seat = seat, .move = take });
      }
  }
  const board = view.View(@This());
  export fn game_abi() i32 { return view.version; }
  export fn game_buffer() i32 { return board.address(); }
  export fn game_initial() i32 { return board.initial(); }
  export fn game_step(state_len: i32, seat: i32, move_len: i32) i32 { return board.step(state_len, seat, move_len); }
  export fn game_result(state_len: i32) i32 { return board.result(state_len); }

Build rules.zig and board.zig with the zig command above, once with -femit-bin=rules.wasm and once with
-femit-bin=view.wasm. Then attach the view and register game.wasm:

  node ${decodeURIComponent(new URL("../scripts/attach-view.mjs", import.meta.url).pathname)} rules.wasm view.wasm game.wasm

The command refuses a second view, a game.wasm over ${MAX_MODULE} bytes, and a view that the interpreter rejects or
that does not draw the opening state.`

export async function openHost(directory, scope) {
  if (scope !== undefined && (typeof scope !== "string" || !/^0x[0-9a-f]{64}$/.test(scope))) {
    throw new Error("A game connection requires a lower-case 32-byte module hash.")
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  // Module games live in their own database. Records of the earlier bytecode games stay in games.sqlite, unread.
  const db = new DatabaseSync(join(directory, "wasm-games.sqlite"))
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS games(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, runtime TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS published(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, runtime TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS moves(game TEXT NOT NULL, tbl TEXT NOT NULL, turn INTEGER NOT NULL, seat INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(game, tbl, turn));`)
  const vm = ManagedRuntime.make(vmLayer)
  const insert = db.prepare("INSERT INTO games VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
  const get = db.prepare("SELECT * FROM games WHERE id=?")
  const history = db.prepare("SELECT turn,seat,data FROM moves WHERE game=? AND tbl=? ORDER BY turn")
  const cached = db.prepare("SELECT * FROM published WHERE id=?")
  const remember = db.prepare("INSERT INTO published VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
  const listed = db.prepare("SELECT id,name,description FROM games WHERE ? IS NULL OR id=? ORDER BY name,id")
  const localListings = () => listed.all(scope ?? null,scope ?? null)
  const gameOf = async id => {
    if (scope && scope !== id) throw new Error("This connection is scoped to another game.")
    if (typeof id !== "string" || !/^0x[0-9a-f]{64}$/.test(id)) throw new Error("Invalid game ID.")
    const row = get.get(id) ?? cached.get(id)
    if (row) return row
    if (!network) throw new Error("Unknown game.")
    const artifact = await network.publication(id)
    remember.run(artifact.id, artifact.name, artifact.description, artifact.runtime)
    return artifact
  }
  const keccak = bytes => vm.runPromise(Effect.flatMap(AbiCodec, codec => codec.keccak256(bytes)))
  const save = async ({ name, description, runtime }) => {
    if (!/^0x(?:[0-9a-f]{2})*$/.test(runtime)) {
      throw new Error('The module in runtime must be "0x" followed by lower-case hex, two digits per byte.')
    }
    if (!name.trim() || name.length > 80 || description.length > 500 ||
      !runtime.startsWith(WASM_MAGIC) || runtime.length > 2 + 2 * MAX_MODULE) {
      throw new Error("Provide a name, a short description and a game module of at most " + MAX_MODULE + " bytes.")
    }
    const rules = { runtime }
    const initial = await vm.runPromise(stateAfter(rules))
    if (await vm.runPromise(resultOf(rules, initial)) !== 0) throw new Error("The initial position must be playable.")
    const id = await keccak(runtime)
    insert.run(id, name, description, runtime)
    const saved = get.get(id)
    if (saved.name !== name || saved.description !== description) throw new Error("This module already has a registered description.")
    return id
  }
  // Only module identities ship as built-ins. The same storage and protocol serve authored games.
  const builtinIds = new Set()
  for (const [key, game] of Object.entries(builtins)) {
    const id = await keccak(moduleOf(game))
    builtinIds.add(id)
    insert.run(id, titled(key), "", moduleOf(game))
  }
  // `until` reads the table as it stood before that turn.
  const readTable = async (game, table, until = Infinity) => {
    const row = await gameOf(game)
    if (typeof table !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(table)) throw new Error("Invalid practice table.")
    const rules = { runtime: row.runtime }
    const events = history.all(game, table).filter(event => event.turn < until)
    let state = await vm.runPromise(stateAfter(rules))
    for (const event of events) {
      state = await vm.runPromise(stateAfter(rules, { state, seat: event.seat, data: event.data }))
    }
    return { state, turn: events.length, result: await vm.runPromise(resultOf(rules, state)) }
  }
  const append = async input => {
    const { game, table, turn, seat, move } = input
    const row = await gameOf(game)
    if (typeof move !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(move)) {
      throw new Error('Invalid move. A move must be "0x" followed by lower-case hex, two digits per byte.')
    }
    if (!Number.isSafeInteger(turn) || turn < 0 || turn >= 1024 || (seat !== 0 && seat !== 1) ||
      move.length > 2 + 2 * MAX_MOVE) throw new Error("Invalid move.")
    const current = await readTable(game, table)
    const prior = db.prepare("SELECT seat,data FROM moves WHERE game=? AND tbl=? AND turn=?")
    const existing = prior.get(game, table, turn)
    if (existing && existing.seat === seat && existing.data === move) return "Recorded."
    if (turn !== current.turn || current.result !== 0) throw new Error("The table has moved on.")
    await vm.runPromise(stateAfter({ runtime: row.runtime }, { state: current.state, seat, data: move }))
    db.prepare("INSERT INTO moves VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING").run(game, table, turn, seat, move)
    const accepted = prior.get(game, table, turn)
    if (accepted.seat !== seat || accepted.data !== move) throw new Error("Another move won this turn.")
    return "Recorded."
  }
  // An agent that just built a module has a file, not hex. Read it here; the rules check decides whether it is a game.
  const moduleHex = async input => {
    if (typeof input.runtime === "string") return input.runtime
    const path = input.path
    if (typeof path !== "string" || !isAbsolute(path) || extname(path) !== ".wasm") {
      throw new Error("Provide the module as 0x-prefixed hex in runtime, or the absolute path of a .wasm file in path.")
    }
    // Validate and read the same descriptor. Bound the read even if a build
    // changes its output file after inspection.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      const invalid = () => new Error("The module must be a regular file of at most " + MAX_MODULE + " bytes.")
      if (!info.isFile() || info.size > MAX_MODULE) throw invalid()
      const bytes = Buffer.alloc(MAX_MODULE + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length-length, length)
        if (bytesRead === 0) break
        length += bytesRead
      }
      if (length > MAX_MODULE) throw invalid()
      return "0x" + bytes.subarray(0,length).toString("hex")
    } finally {
      await file.close()
    }
  }
  // The work limit counts calls. A module can make each call slow, so a clock bounds the whole search too.
  const consider = search => vm.runPromise(search.pipe(Effect.timeoutOrElse({ duration: "10 seconds",
    orElse: () => Effect.fail(new Error("The computer took too long on this game.")) })))
  const network = await localNetwork(directory, gameLayer)
  const connected = () => {
    if (!network) throw new Error("Base lobbies are offline.")
    return network
  }
  const register = Layer.mergeAll(
    Interpreter.layerWithImplementations(proveGame,ProveGame.toLayer(input=>Effect.tryPromise(()=>proveTerminalMatch(connected(),input)))),
    Interpreter.layerWithImplementations(submitMove, SubmitMove.toLayer(p => Effect.tryPromise(() =>
      connected().submit(p.game,p.matchId,JSON.parse(p.event))))),
    Interpreter.layerWithImplementations(createGame, RegisterGame.toLayer(p => Effect.promise(() => save(p)))),
    Interpreter.layerWithImplementations(playGame, RecordMove.toLayer(p => Effect.promise(() => append(p))))
  )
  const workspace = join(directory, "workspace")
  await mkdir(workspace, { recursive: true })
  const host = ManagedRuntime.make(NodeRuntime.layerHost({
    filename: join(directory, "runs.sqlite"), workspaceRoot: workspace, owner: { hostId: hostname() }, signals: []
  }, register).pipe(Layer.provideMerge(Layer.succeed(Logger.LogToStderr, true))))
  // Equal calls share one durable run: a repeat joins a run in progress and gets the answer of a completed one.
  // A failure is no answer. The journal replays it under its ID for good, so the next equal call starts a new
  // attempt under the next ID. The first attempt keeps the plain digest, which is the ID in existing journals.
  const durable = (flow, payload, ...key) => host.runPromise(Effect.gen(function* () {
    for (let attempt = 0; ; attempt++) {
      const executionId = attempt === 0 ? digest(...key) : digest(...key, attempt)
      const settled = yield* flow.poll(executionId).pipe(
        Effect.catchTag("@smthrs/flow/FlowExecutionNotFound", () => Effect.succeedNone))
      const failed = Option.isSome(settled) && settled.value._tag === "Complete" && Exit.isFailure(settled.value.exit)
      if (!failed) return yield* flow.execute(payload, { executionId })
    }
  }))
  const interpreter = await Effect.runPromise(QuickJsRunner.make({ steps: 2048 }))
  async function call(name, input) {
    switch (name) {
      case "games/guide": return guide
      case "games/list": {
        const games = new Map(localListings().map(game => [game.id, game]))
        const saved = db.prepare("SELECT id,name,description FROM published WHERE ? IS NULL OR id=?").all(scope ?? null,scope ?? null)
        for (const game of [...saved, ...await (network?.published().catch(() => []) ?? [])]) {
          if ((!scope || scope === game.id) && !games.has(game.id)) games.set(game.id, game)
        }
        return [...games.values()]
      }
      case "games/create": {
        if (scope) throw new Error("Creating games requires an app connection.")
        const { name, description } = input
        if (typeof name !== "string" || typeof description !== "string") throw new Error("Invalid game.")
        const runtime = await moduleHex(input)
        return durable(createGame, { name, description, runtime }, "create", name, description, runtime)
      }
      case "game/rules": return gameOf(input.game)
      case "game/deployment": {
        // The WasmGame contract publishes the module and pins the hash of its initial state.
        const { runtime } = await gameOf(input.game)
        const initial = await vm.runPromise(stateAfter({ runtime }))
        const {chainId, value, data} = await vm.runPromise(publishGame(runtime, initial))
        return {chainId, value, data}
      }
      case "match/tables": case "match/create": case "match/join":
      case "match/prove": case "match/witness": case "match/observe": case "match/prepare": case "match/settlement": case "match/submit": {
        await gameOf(input.game)
        const live = connected()
        if (name === "match/tables") return live.tables(input.game)
        if (name === "match/create") return live.create(input.game,input.rules,input.proof ?? 0)
        if (name === "match/join") return live.join(input.game,input.matchId)
        if (name === "match/observe") return live.observe(input.game,input.matchId)
        if (name === "match/prepare") return live.prepare(input.game,input.matchId,input.seat,input.move)
        if (name === "match/witness") return live.witness(input.game,input.matchId)
        if (name === "match/prove") {
          const {head} = await live.witness(input.game,input.matchId)
          const payload = {game:input.game,matchId:input.matchId,head}
          return durable(proveGame,payload,"prove",payload)
        }
        if (name === "match/settlement") return live.settlement(input.game,input.matchId,input.proof ?? "0x")
        const event = await vm.runPromise(parseWire(input.event))
        const payload = {game:input.game,matchId:input.matchId,event:JSON.stringify(event)}
        return durable(submitMove,payload,"submit",payload)
      }
      case "practice/observe": return readTable(input.game, input.table)
      case "practice/moves": {
        const { runtime } = await gameOf(input.game)
        const { state, turn, result } = await readTable(input.game, input.table)
        const moves = await consider(legalMoves({ runtime }, state))
        return { turn, result, moves: moves.map(({ seat, data }) => ({ seat, move: data })) }
      }
      case "practice/reply": {
        const { game, table, turn } = input
        const { runtime } = await gameOf(game)
        // The choice depends only on the position, so a repeated request finds the move it already recorded.
        // A different move at this turn stands: practice/play refuses to replace it.
        const before = await readTable(game, table, turn)
        if (before.turn !== turn) throw new Error("The table has moved on.")
        const { seat, data: move } = await consider(chooseMove({ runtime }, before.state))
        await call("practice/play", { game, table, turn, seat, move })
        const { state, result } = await readTable(game, table, turn + 1)
        return { turn, seat, move, state, result }
      }
      case "practice/play": {
        await gameOf(input.game)
        const { game, table, turn, seat, move } = input
        return durable(playGame, { game, table, turn, seat, move }, "play", game, table, turn, seat, move)
      }
      default: throw new Error("Unknown capability.")
    }
  }
  return {
    call, builtinIds, network, localListings,
    async run(code) {
      if (typeof code !== "string" || Buffer.byteLength(code) > MAX_SCRIPT) throw new Error("Invalid script.")
      const outcome = await Effect.runPromise(interpreter.run(Script.make(code), request =>
        Effect.tryPromise({ try: () => call(request.name, request.payload ?? {}), catch: e => e })))
      if (outcome._tag !== "Done") throw new Error("The script must return done(value).")
      return outcome.value
    },
    async close() { await host.dispose(); await network?.close(); await vm.dispose(); db.close() }
  }
}
