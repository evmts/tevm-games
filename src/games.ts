/**
 * View codecs for the two bespoke games. These decode engine state for
 * display and suggest which controls to offer. They are not the rules: the
 * engine (Zig WASM behind `EnginePort`) accepts or rejects every
 * move and decides every result.
 *
 * Lines:    9 bytes, one per cell, row-major. 0 empty, otherwise seat + 1.
 *           A move is one byte: the cell index 0..8. Seat 0 moves first, so
 *           the seat to move is the parity of the filled cells.
 * Takeaway: 2 bytes, [remaining, nextSeat]. A move is one byte: 1, 2 or 3.
 * Volley:   26 bytes: 25 cells, row-major, then the row the next stone must land in,
 *           or 5 for any row. A move is one byte: the cell index 0..24.
 */
import type { GameKind, Hex, PaidGame, Seat } from "./port.ts"

export const GAME_KINDS: ReadonlyArray<GameKind> = ["volley", "lines", "takeaway"]

/** Volley has no Base publication, so it is played free or as practice. */
export const isPaidGame = (game: GameKind): game is PaidGame => game !== "volley"

const TAKEAWAY_PILE = 13
const VOLLEY_SIDE = 5
/** The row byte that leaves the player free to choose. */
export const ANY_ROW = 5

export const GAME_COPY: Record<GameKind, { readonly name: string; readonly rule: string }> = {
  volley: {
    name: "Volley",
    rule: "Get four in a row. The column you play is the row your opponent must play next. A full board goes to the second player."
  },
  lines: { name: "Lines", rule: "Claim three cells in a row. Nine cells, two seats." },
  takeaway: { name: "Takeaway", rule: `Take 1, 2 or 3 from a pile of ${TAKEAWAY_PILE}. The last take wins.` }
}

export interface Decoded {
  /** Lines: nine cell values. Volley: 25. Takeaway: empty. */
  readonly cells: ReadonlyArray<number>
  /** Takeaway: items left. Volley: the row to play in, or `ANY_ROW`. Lines: 0. */
  readonly remaining: number
  /** The seat the encoding says moves next. */
  readonly turn: Seat
}

export const hexToBytes = (hex: string): ReadonlyArray<number> | null => {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(hex)) return null
  const bytes: Array<number> = []
  for (let i = 2; i < hex.length; i += 2) bytes.push(Number.parseInt(hex.slice(i, i + 2), 16))
  return bytes
}

/** One byte of `moveData`. */
export const byteHex = (value: number): Hex => `0x${value.toString(16).padStart(2, "0")}`

export const decode = (game: GameKind, state: string): Decoded | null => {
  const bytes = hexToBytes(state)
  if (bytes === null) return null
  if (game === "lines") {
    if (bytes.length !== 9 || bytes.some((cell) => cell > 2)) return null
    const filled = bytes.filter((cell) => cell !== 0).length
    return { cells: bytes, remaining: 0, turn: filled % 2 === 0 ? 0 : 1 }
  }
  if (game === "volley") {
    const cells = bytes.slice(0, VOLLEY_SIDE * VOLLEY_SIDE)
    const row = bytes[cells.length]
    if (bytes.length !== VOLLEY_SIDE * VOLLEY_SIDE + 1 || row === undefined || row > ANY_ROW || cells.some((cell) => cell > 2)) return null
    return { cells, remaining: row, turn: cells.filter((cell) => cell !== 0).length % 2 === 0 ? 0 : 1 }
  }
  if (bytes.length !== 2) return null
  const [remaining, next] = bytes as [number, number]
  if (remaining > TAKEAWAY_PILE || next > 1) return null
  return { cells: [], remaining, turn: next === 0 ? 0 : 1 }
}

/** Moves worth offering as controls. The engine still has the final word. */
export const optionsOf = (game: GameKind, decoded: Decoded): ReadonlyArray<number> =>
  game === "lines"
    ? decoded.cells.flatMap((cell, index) => (cell === 0 ? [index] : []))
    : game === "volley"
    ? decoded.cells.flatMap((cell, index) =>
      cell === 0 && (decoded.remaining === ANY_ROW || Math.floor(index / VOLLEY_SIDE) === decoded.remaining) ? [index] : [])
    : [1, 2, 3].filter((take) => take <= decoded.remaining)

export const describeMove = (game: GameKind, moveData: string): string => {
  const bytes = hexToBytes(moveData)
  if (bytes === null || bytes.length !== 1) return `Move ${moveData}`
  const value = bytes[0] as number
  if (game === "takeaway") return `Took ${value}`
  const side = game === "lines" ? 3 : VOLLEY_SIDE
  return `Row ${Math.floor(value / side) + 1}, column ${(value % side) + 1}`
}

/** The cells of a finished line, for highlighting. Empty when nobody has one. */
export const winningCells = (game: GameKind, cells: ReadonlyArray<number>): ReadonlyArray<number> => {
  if (game === "takeaway") return []
  const side = game === "lines" ? 3 : VOLLEY_SIDE
  const length = game === "lines" ? 3 : 4
  for (let start = 0; start < cells.length; start += 1) {
    const owner = cells[start]
    if (!owner) continue
    const row = Math.floor(start / side)
    const column = start % side
    for (const [down, right] of [[0, 1], [1, 0], [1, 1], [1, -1]] as const) {
      const lastColumn = column + right * (length - 1)
      if (row + down * (length - 1) >= side || lastColumn >= side || lastColumn < 0) continue
      const line = Array.from({ length }, (_, step) => (row + down * step) * side + column + right * step)
      if (line.every((cell) => cells[cell] === owner)) return line
    }
  }
  return []
}
