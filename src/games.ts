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
 */
import type { GameKind, Hex, Seat } from "./port.ts"

export const GAME_KINDS: ReadonlyArray<GameKind> = ["lines", "takeaway"]

const TAKEAWAY_PILE = 13

export const GAME_COPY: Record<GameKind, { readonly name: string; readonly rule: string }> = {
  lines: { name: "Lines", rule: "Claim three cells in a row. Nine cells, two seats." },
  takeaway: { name: "Takeaway", rule: `Take 1, 2 or 3 from a pile of ${TAKEAWAY_PILE}. The last take wins.` }
}

export interface Decoded {
  /** Lines: nine cell values. Takeaway: empty. */
  readonly cells: ReadonlyArray<number>
  /** Takeaway: items left. Lines: 0. */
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
  if (bytes.length !== 2) return null
  const [remaining, next] = bytes as [number, number]
  if (remaining > TAKEAWAY_PILE || next > 1) return null
  return { cells: [], remaining, turn: next === 0 ? 0 : 1 }
}

/** Moves worth offering as controls. The engine still has the final word. */
export const optionsOf = (game: GameKind, decoded: Decoded): ReadonlyArray<number> =>
  game === "lines"
    ? decoded.cells.flatMap((cell, index) => (cell === 0 ? [index] : []))
    : [1, 2, 3].filter((take) => take <= decoded.remaining)

export const describeMove = (game: GameKind, moveData: string): string => {
  const bytes = hexToBytes(moveData)
  if (bytes === null || bytes.length !== 1) return `Move ${moveData}`
  const value = bytes[0] as number
  return game === "lines"
    ? `Row ${Math.floor(value / 3) + 1}, column ${(value % 3) + 1}`
    : `Took ${value}`
}
