/**
 * A match record: everything a stranger needs to replay a free match, and nothing that asks for
 * trust. It holds no result, state or timestamp, because those are derived or unprovable.
 *
 * The link form packs the same fields into the address, so the link is the record:
 *
 *   version 1 · table 16 · rulesHash 32 · seat0 20 · seat1 20 · moves
 *   move = seat 1 · length 1 · data · signature 65
 *
 * `agent/replay.mjs` reads both forms with no dependency on this app.
 */
import type { GuestMove } from "../network/guest.vibe"
import type { Hex } from "./port.ts"

export const RECORD_FORMAT = "tevm-games.match.v1"
const VERSION = 1
const HEAD = 1 + 16 + 32 + 20 + 20
const SIGNATURE = 65
/** Longer than any match of the built-in games, short enough to refuse a hostile link at once. */
const MAX_LINK = 24_000

export interface MatchRecord {
  readonly table: Hex
  readonly rulesHash: Hex
  readonly seats: readonly [Hex, Hex]
  readonly moves: ReadonlyArray<GuestMove>
}

const damaged = () => new Error("This match record is damaged or incomplete. Ask for the link or file again.")

const bytesOf = (hex: string) => Uint8Array.from(hex.slice(2).match(/../g) ?? [], pair => Number.parseInt(pair, 16))
const hexOf = (bytes: Uint8Array) => ("0x" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")) as Hex

/** The record as URL-safe text. */
export function encodeRecord(record: MatchRecord): string {
  const parts: Uint8Array[] = [Uint8Array.of(VERSION), bytesOf(record.table), bytesOf(record.rulesHash), ...record.seats.map(bytesOf)]
  for (const move of record.moves) {
    const data = bytesOf(move.data)
    if (data.length > 255) throw new Error("This match is too long for a link. Save it as a file.")
    parts.push(Uint8Array.of(move.seat, data.length), data, bytesOf(move.signature))
  }
  let binary = ""
  for (const part of parts) for (const byte of part) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export function decodeRecord(text: string): MatchRecord {
  if (text.length > MAX_LINK || !/^[A-Za-z0-9_-]+$/.test(text)) throw damaged()
  let bytes: Uint8Array
  try {
    bytes = Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), letter => letter.charCodeAt(0))
  } catch { throw damaged() }
  if (bytes.length < HEAD || bytes[0] !== VERSION) throw damaged()
  let at = 1
  const take = (count: number) => {
    if (at + count > bytes.length) throw damaged()
    const part = bytes.subarray(at, at + count)
    at += count
    return part
  }
  const table = hexOf(take(16))
  const rulesHash = hexOf(take(32))
  const seats = [hexOf(take(20)), hexOf(take(20))] as const
  const moves: GuestMove[] = []
  while (at < bytes.length) {
    const [seat, length] = take(2) as unknown as [number, number]
    if (seat !== 0 && seat !== 1) throw damaged()
    moves.push({ seat, data: hexOf(take(length)), signature: hexOf(take(SIGNATURE)) })
  }
  return { table, rulesHash, seats, moves }
}

/** The file form. It carries the rules, so it replays after this site is gone. */
export const recordFile = (record: MatchRecord, module: Hex): string =>
  JSON.stringify({ format: RECORD_FORMAT, ...record, module }, null, 2) + "\n"

/** Reads a saved file. The replay checks the module against `rulesHash`, so it is not read here. */
export function parseRecordFile(text: string): MatchRecord {
  let value: any
  try { value = JSON.parse(text) } catch { throw damaged() }
  const hex = (input: unknown, bytes: number) => typeof input === "string" && new RegExp(`^0x[0-9a-f]{${bytes * 2}}$`).test(input)
  if (value?.format !== RECORD_FORMAT || !hex(value.table, 16) || !hex(value.rulesHash, 32) ||
    !Array.isArray(value.seats) || value.seats.length !== 2 || !value.seats.every((seat: unknown) => hex(seat, 20)) ||
    !Array.isArray(value.moves) || value.moves.length > 1024 || !value.moves.every((move: any) =>
      (move?.seat === 0 || move?.seat === 1) && typeof move.data === "string" && /^0x(?:[0-9a-f]{2}){0,1024}$/.test(move.data) &&
      hex(move.signature, SIGNATURE))) throw damaged()
  return {
    table: value.table, rulesHash: value.rulesHash, seats: value.seats,
    moves: value.moves.map((move: GuestMove) => ({ seat: move.seat, data: move.data, signature: move.signature }))
  }
}
