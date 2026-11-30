// Blockscout's Base index: the provider for everything a node cannot answer without scanning
// history. Every field is untrusted. Addresses and numbers are validated, text is bounded and
// rendered as text, and no URL from a response is ever opened. A response that does not have
// the documented shape fails the read; it is never shown as an empty result.
import { ADDRESS, TX_HASH, plain } from "./units.ts"

export interface IndexedToken {
  readonly address: string
  readonly symbol: string
  readonly name: string
  readonly decimals: number
  readonly balance: bigint
}
export interface IndexedTransaction {
  readonly hash: string
  readonly time: number
  readonly from: string
  readonly to: string | null
  readonly wei: bigint
  readonly ok: boolean
  readonly method: string
}
export interface IndexedTransfer {
  readonly hash: string
  readonly time: number
  readonly from: string
  readonly to: string
  readonly token: string
  readonly symbol: string
  readonly decimals: number
  readonly units: bigint
}
export interface IndexedNft {
  readonly collection: string
  readonly name: string
  readonly id: bigint
  readonly standard: string
}
export interface IndexedApproval {
  readonly token: string
  readonly spender: string
}
export interface IndexedSearchHit {
  readonly address: string
  readonly symbol: string
  readonly name: string
}

export interface Indexer {
  /** Exact discovery range, including the cursor for the preceding page. */
  scope?(kind:"portfolio"|"history"|"collectibles"|"allowances"): {message:string; before:bigint|null; asOf:bigint}|null
  tokens(owner: string): Promise<ReadonlyArray<IndexedToken>>
  transactions(owner: string): Promise<ReadonlyArray<IndexedTransaction>>
  transfers(owner: string): Promise<ReadonlyArray<IndexedTransfer>>
  nfts(owner: string): Promise<ReadonlyArray<IndexedNft>>
  /** Distinct ERC-20 (token, spender) pairs discovered for `owner`, newest first. */
  approvals(owner: string): Promise<ReadonlyArray<IndexedApproval>>
  searchTokens(query: string): Promise<ReadonlyArray<IndexedSearchHit>>
}

type Json = Record<string, unknown>
const UNREADABLE = "Blockscout returned a response this app cannot read."
const APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"

const record = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null
const address = (value: unknown): string | null =>
  typeof value === "string" && ADDRESS.test(value) ? value.toLowerCase() : null
/** Blockscout nests an address as `{ hash }`. */
const party = (value: unknown): string | null => address(record(value)?.["hash"])
/** A token's address moved from `address` to `address_hash` between API releases. */
const tokenAddress = (token: Json): string | null => address(token["address_hash"]) ?? address(token["address"])
const digits = (value: unknown): bigint | null =>
  typeof value === "string" && /^\d{1,78}$/.test(value) ? BigInt(value) : null
const decimalsOf = (value: unknown): number | null => {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d{1,2}$/.test(value) ? Number(value) : NaN
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 36 ? parsed : null
}
const seconds = (value: unknown): number => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000)
}
const hash = (value: unknown): string | null =>
  typeof value === "string" && TX_HASH.test(value) ? value.toLowerCase() : null

function items(body: unknown): unknown[] {
  const list = Array.isArray(body) ? body : record(body)?.["items"]
  if (!Array.isArray(list)) throw new Error(UNREADABLE)
  return list
}

/** `origin` is a Blockscout instance, for example https://base.blockscout.com. */
export function blockscout(origin: string, request: typeof fetch = fetch): Indexer {
  async function get(path: string): Promise<unknown> {
    let response: Response
    try {
      response = await request(new URL(path, origin), { headers: { accept: "application/json" } })
    } catch {
      throw new Error("Blockscout could not be reached. Indexed data is unavailable.")
    }
    if (response.status === 429) throw new Error("Blockscout is rate limiting this browser. Try again in a minute.")
    if (!response.ok) throw new Error("Blockscout answered with status " + response.status + ". Indexed data is unavailable.")
    try {
      return await response.json()
    } catch {
      throw new Error(UNREADABLE)
    }
  }
  const of = (owner: string) => {
    if (!ADDRESS.test(owner)) throw new Error("Enter a 20-byte address.")
    return "/api/v2/addresses/" + owner.toLowerCase()
  }

  return {
    async tokens(owner) {
      const found: IndexedToken[] = []
      for (const entry of items(await get(of(owner) + "/token-balances"))) {
        const row = record(entry)
        const token = record(row?.["token"])
        if (row === null || token === null || token["type"] !== "ERC-20") continue
        const at = tokenAddress(token)
        const decimals = decimalsOf(token["decimals"])
        const balance = digits(row["value"])
        if (at === null || decimals === null || balance === null || balance === 0n) continue
        found.push({ address: at, symbol: plain(token["symbol"], 16), name: plain(token["name"], 40), decimals, balance })
      }
      return found
    },

    async transactions(owner) {
      const found: IndexedTransaction[] = []
      for (const entry of items(await get(of(owner) + "/transactions"))) {
        const row = record(entry)
        if (row === null) continue
        const id = hash(row["hash"])
        const from = party(row["from"])
        const wei = digits(row["value"])
        if (id === null || from === null || wei === null) continue
        found.push({
          hash: id, time: seconds(row["timestamp"]), from, to: party(row["to"]), wei,
          ok: row["status"] === "ok", method: plain(row["method"], 32)
        })
      }
      return found
    },

    async transfers(owner) {
      const found: IndexedTransfer[] = []
      for (const entry of items(await get(of(owner) + "/token-transfers?type=ERC-20"))) {
        const row = record(entry)
        const token = record(row?.["token"])
        const total = record(row?.["total"])
        if (row === null || token === null || total === null) continue
        const id = hash(row["transaction_hash"]) ?? hash(row["tx_hash"])
        const from = party(row["from"])
        const to = party(row["to"])
        const at = tokenAddress(token)
        const decimals = decimalsOf(total["decimals"]) ?? decimalsOf(token["decimals"])
        const units = digits(total["value"])
        if (id === null || from === null || to === null || at === null || decimals === null || units === null) continue
        found.push({
          hash: id, time: seconds(row["timestamp"]), from, to, token: at,
          symbol: plain(token["symbol"], 16), decimals, units
        })
      }
      return found
    },

    async nfts(owner) {
      const found: IndexedNft[] = []
      for (const entry of items(await get(of(owner) + "/nft?type=ERC-721%2CERC-1155"))) {
        const row = record(entry)
        const token = record(row?.["token"])
        if (row === null || token === null) continue
        const at = tokenAddress(token)
        const id = digits(row["id"])
        const standard = row["token_type"] === "ERC-721" || row["token_type"] === "ERC-1155" ? row["token_type"] : null
        if (at === null || id === null || standard === null) continue
        found.push({ collection: at, name: plain(token["name"], 40), id, standard })
      }
      return found
    },

    async approvals(owner) {
      if (!ADDRESS.test(owner)) throw new Error("Enter a 20-byte address.")
      const topic = "0x" + owner.slice(2).toLowerCase().padStart(64, "0")
      const body = record(await get(
        "/api?module=logs&action=getLogs&fromBlock=0&toBlock=latest&topic0=" + APPROVAL_TOPIC +
        "&topic1=" + topic + "&topic0_1_opr=and"
      ))
      const result = body?.["result"]
      // Blockscout answers a search without matches with status "0" and this message.
      if (body?.["message"] === "No logs found" || body?.["message"] === "No records found") return []
      if (!Array.isArray(result)) throw new Error(UNREADABLE)
      const seen = new Set<string>()
      const found: IndexedApproval[] = []
      for (let index = result.length - 1; index >= 0; index -= 1) {
        const row = record(result[index])
        const topics = row?.["topics"]
        const token = address(row?.["address"])
        // ERC-721 approvals share this topic and carry the token ID as a fourth topic.
        if (token === null || !Array.isArray(topics) || topics.filter(value => typeof value === "string").length !== 3) continue
        const spenderTopic = topics[2]
        if (topics[1] !== topic || typeof spenderTopic !== "string" || !/^0x0{24}[0-9a-f]{40}$/.test(spenderTopic)) continue
        const spender = "0x" + spenderTopic.slice(26)
        const key = token + ":" + spender
        if (seen.has(key)) continue
        seen.add(key)
        found.push({ token, spender })
      }
      return found
    },

    async searchTokens(query) {
      const found: IndexedSearchHit[] = []
      for (const entry of items(await get("/api/v2/search?q=" + encodeURIComponent(query.slice(0, 64))))) {
        const row = record(entry)
        if (row === null || row["type"] !== "token" || row["token_type"] !== "ERC-20") continue
        const at = tokenAddress(row)
        if (at === null) continue
        found.push({ address: at, symbol: plain(row["symbol"], 16), name: plain(row["name"], 40) })
      }
      return found
    }
  }
}
