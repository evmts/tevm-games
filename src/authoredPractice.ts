import type { Hex } from "@tevm/effect"
import { moduleId } from "./player.vibe"
import { projectBoard } from "./presentation.vibe"
import { ruleRuntime } from "./engine.ts"
import { stateAfter, resultOf, type Rules } from "../channel/Rules.vibe"
import { mcpConfiguration, readAuthored } from "./localCatalog.ts"

const MAX_MOVES = 1024
// A move is at most 1024 bytes.
const movePattern = /^0x(?:[0-9a-fA-F]{2}){0,1024}$/
// Histories of module games have their own keys. Histories of the earlier bytecode games are never replayed.
const HISTORY_KEY = "arcade.wasm.practice."
const CONFIG_KEY = "arcade.wasm.agent."

interface Move { seat: number; data: Hex }
function validMove(value: unknown): value is Move {
  if (!value || typeof value !== "object") return false
  const move = value as Partial<Move>
  return (move.seat === 0 || move.seat === 1) && typeof move.data === "string" && movePattern.test(move.data)
}
function stored(key: string) { try { return localStorage.getItem(key) } catch { return null } }
function store(key: string, value: string) { try { localStorage.setItem(key, value) } catch { /* Play continues without storage. */ } }

/** The agent configuration for this game. Offline, the last one this device saw. */
async function agentConfiguration(id: string) {
  const fresh = await mcpConfiguration(id).catch(() => null)
  if (fresh) store(CONFIG_KEY + id, fresh)
  return fresh ?? stored(CONFIG_KEY + id) ?? ""
}

// A scene is one to 128 records of eight bytes.
const scenePattern = /^0x(?:[0-9a-fA-F]{16}){1,128}$/

/** `scene` is the board the module projects from `state`, or "" when it projects none. */
export interface PracticeView { name: string; state: string; scene: string; result: number; turns: number; config: string; damaged: boolean }
export async function practiceSession(id: string) {
  const artifact = await readAuthored(id)
  const rules: Rules = { runtime: artifact.runtime }
  // A game is identified by the hash of its module. A cached record cannot stand in for another game.
  const codeHash = await ruleRuntime.runPromise(moduleId(rules.runtime))
  if (codeHash !== id) throw new Error("Game module differs from its catalogue entry.")
  const config = await agentConfiguration(id)
  const key = HISTORY_KEY + id
  // Validate the module separately. A broken game cannot be repaired by deleting its history.
  const opening = await ruleRuntime.runPromise(stateAfter(rules))
  const openingResult = await ruleRuntime.runPromise(resultOf(rules, opening))
  let moves: Move[] = []
  let state = opening
  let result = openingResult
  let damaged = false
  try {
    const history: unknown = JSON.parse(stored(key) ?? "[]")
    if (!Array.isArray(history) || history.length > MAX_MOVES || !history.every(validMove)) throw new Error("Invalid practice history.")
    for (const {seat, data} of history) {
      if (result) throw new Error("Move after game over.")
      state = await ruleRuntime.runPromise(stateAfter(rules, { state, seat, data }))
      result = await ruleRuntime.runPromise(resultOf(rules, state))
      moves.push({ seat, data })
    }
  } catch {
    // Preserve the original record until the player explicitly restarts.
    damaged = true
    moves = []
    state = opening
    result = openingResult
  }
  // The board is optional. A module without one, or one whose view fails, plays through the hex field.
  const project = async (of: Hex): Promise<string> => {
    const scene = await ruleRuntime.runPromise(projectBoard(rules.runtime, of)).catch(() => null)
    return scene !== null && scenePattern.test(scene) ? scene : ""
  }
  const openingScene = await project(opening)
  let scene = state === opening ? openingScene : await project(state)
  const view = (): PracticeView => ({ name: artifact.name, state, scene, result, turns: moves.length, config, damaged })
  return {
    view,
    restart() {
      store(key, "[]")
      moves = []
      state = opening
      result = openingResult
      scene = openingScene
      damaged = false
      return view()
    },
    async play(seat: number, input: string) {
      if (damaged || result || (seat !== 0 && seat !== 1) || moves.length >= MAX_MOVES || !movePattern.test(input)) throw new Error("Enter move bytes for an active seat.")
      const move = { seat, data: input.toLowerCase() as Hex }
      const priorState = state
      const priorMoves = moves
      const priorTurn = moves.length
      const next = await ruleRuntime.runPromise(stateAfter(rules, { state:priorState, ...move }))
      const outcome = await ruleRuntime.runPromise(resultOf(rules,next))
      const board = await project(next)
      if (moves!==priorMoves || state!==priorState || moves.length!==priorTurn) throw new Error("The table changed before this move was accepted.")
      store(key, JSON.stringify([...moves,move]))
      moves.push(move)
      state = next
      scene = board
      result = outcome
      return view()
    }
  }
}
let session: Awaited<ReturnType<typeof practiceSession>>
export async function loadPractice(id: string) { session = await practiceSession(id) }
export function currentPractice() { return session }
