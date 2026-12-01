// Exact amount, address and hex handling for the Base utilities. No floating point touches a balance.

export const ADDRESS = /^0x[0-9a-fA-F]{40}$/
export const TX_HASH = /^0x[0-9a-fA-F]{64}$/
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
/** Allowances at or above 2^255 are shown as unlimited. */
export const UNLIMITED = 1n << 255n

/** A lower-case 20-byte address, or null. Mixed-case input is checked against EIP-55 in chain.vibe. */
export function lowerAddress(value: unknown): string | null {
  return typeof value === "string" && ADDRESS.test(value.trim()) ? value.trim().toLowerCase() : null
}

/**
 * Parse a decimal amount into base units. Returns null unless the text is a plain positive
 * decimal with at most `decimals` fractional digits. Nothing is rounded.
 */
export function parseUnits(text: string, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null
  const match = /^(\d{1,78})(?:\.(\d{1,255}))?$/.exec(text.trim())
  if (match === null) return null
  const fraction = match[2] ?? ""
  if (fraction.length > decimals) return null
  const units = BigInt(match[1] + fraction.padEnd(decimals, "0"))
  return units > 0n && units < (1n << 256n) ? units : null
}

/** Base units as an exact decimal string. Trailing zeros are dropped. Nothing is rounded. */
export function formatUnits(units: bigint, decimals: number): string {
  const negative = units < 0n
  const digits = (negative ? -units : units).toString().padStart(decimals + 1, "0")
  const whole = digits.slice(0, digits.length - decimals)
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "")
  return (negative ? "-" : "") + whole + (fraction === "" ? "" : "." + fraction)
}

/** The same amount cut (never rounded up) to `places` fractional digits, for dense tables. */
export function trimUnits(units: bigint, decimals: number, places: number): string {
  const exact = formatUnits(units, decimals)
  const dot = exact.indexOf(".")
  if (dot < 0 || exact.length - dot - 1 <= places) return exact
  const cut = places === 0 ? exact.slice(0, dot) : exact.slice(0, dot + 1 + places).replace(/\.?0+$/, "")
  if (cut === "0") return "<" + formatUnits(1n, places)
  if (cut === "-0") return ">-" + formatUnits(1n, places)
  return cut + "…"
}

/** A canonical JSON-RPC quantity: 0x0, or hex with no leading zero. */
export function quantity(value: bigint): string {
  return "0x" + value.toString(16)
}

/** One 32-byte ABI word, without 0x. */
export function word(value: bigint): string {
  if (value < 0n || value >= 1n << 256n) throw RangeError("Value exceeds a uint256 ABI word.")
  return value.toString(16).padStart(64, "0")
}

/** An address as one ABI word, without 0x. */
export function addressWord(address: string): string {
  if (!ADDRESS.test(address)) throw TypeError("Expected a full 20-byte address.")
  return address.slice(2).toLowerCase().padStart(64, "0")
}

/** The 32-byte words of ABI return data. Empty when the data is not whole words. */
export function words(data: string): string[] {
  const body = data.startsWith("0x") ? data.slice(2) : data
  if (body.length === 0 || body.length % 64 !== 0 || !/^[0-9a-fA-F]+$/.test(body)) return []
  return body.match(/.{64}/g) ?? []
}

/** An ABI word that must hold an address: twelve zero bytes, then twenty address bytes. */
export function wordAddress(value: string | undefined): string | null {
  return value !== undefined && /^0{24}[0-9a-fA-F]{40}$/.test(value) ? "0x" + value.slice(24).toLowerCase() : null
}

/**
 * ABI return data holding one string, or the bytes32 some older tokens return instead.
 * Null when the data is neither.
 */
export function decodeText(data: string): string | null {
  const all = words(data)
  const bytes = (hex: string) => {
    const out = new Uint8Array(hex.length / 2)
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  try {
    if (all.length === 1) {
      const raw = bytes(all[0]!)
      const end = raw.indexOf(0)
      return new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, end < 0 ? 32 : end))
    }
    if (all.length < 2 || BigInt("0x" + all[0]) !== 32n) return null
    const length = BigInt("0x" + all[1])
    if (length > BigInt((all.length - 2) * 32)) return null
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes(all.slice(2).join("")).subarray(0, Number(length)))
  } catch {
    return null
  }
}

/** The tail of an ABI-encoded string argument: its length word, then its bytes padded to whole words. */
export function encodeText(text: string): string {
  const raw = new TextEncoder().encode(text)
  const hex = Array.from(raw, byte => byte.toString(16).padStart(2, "0")).join("")
  return word(BigInt(raw.length)) + hex.padEnd(Math.ceil(raw.length / 32) * 64, "0")
}

/**
 * A Basename in full, lower-case form ("name.base.eth"), or null. A bare label gains the
 * suffix. Only a-z, 0-9 and inner hyphens are accepted: other names need ENS normalization
 * this app does not ship, and guessing it could resolve a different name.
 */
export function normalizeBasename(input: string): string | null {
  const text = input.trim().toLowerCase()
  const label = text.endsWith(".base.eth") ? text.slice(0, -".base.eth".length) : text
  return /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(label) ? label + ".base.eth" : null
}

export function shortAddress(address: string): string {
  return address.slice(0, 6) + "…" + address.slice(-4)
}

/** The in-app explorer route for an address. */
export function explorerLink(address: string): string {
  return "#/explorer/" + address.toLowerCase()
}

/** Seconds since the epoch as a UTC timestamp to the minute. */
export function utc(seconds: bigint | number): string {
  const date = new Date(Number(seconds) * 1000)
  return Number.isNaN(date.getTime()) ? "unknown time" : date.toISOString().slice(0, 16).replace("T", " ") + " UTC"
}

/** A ray (1e27) annual rate as a percentage with two decimals, cut not rounded. */
export function rayPercent(ray: bigint): string {
  return formatUnits(ray / 10n ** 21n, 4).replace(/(\.\d{2})\d+$/, "$1") + "%"
}

/** Indexer text is untrusted: keep printable characters, drop bidi controls and bound the length. */
export function plain(value: unknown, limit = 64): string {
  if (typeof value !== "string") return ""
  const clean = value.replace(/[^\x20-\x7e\u00a0-\ufffd]|[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "").trim()
  return clean.length > limit ? clean.slice(0, limit) + "…" : clean
}
