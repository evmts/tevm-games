import { explorerPath } from "./model.vibe"
export interface ExplorerRoute {
  readonly query: string
  readonly before?: bigint
  readonly page: number
}

export function parseRoute(input: string): ExplorerRoute | undefined {
  const [raw, search = "", ...extra] = input.trim().split("?")
  if (extra.length) return undefined
  let value: string
  try { value = decodeURIComponent(raw ?? "").trim() } catch { return undefined }
  if (value && !/^(?:[0-9]{1,18}|0x[0-9a-f]{40}|0x[0-9a-f]{64})$/i.test(value)) return undefined
  const params = new URLSearchParams(search)
  if ([...params.keys()].some(key => !["before", "page"].includes(key) || params.getAll(key).length !== 1)) return undefined
  const before = params.get("before")
  const page = params.get("page") ?? "1"
  if (before !== null && !/^\d{1,18}$/.test(before) || !/^[1-9]\d{0,6}$/.test(page)) return undefined
  const query = /^\d+$/.test(value) ? BigInt(value).toString() : value.toLowerCase()
  const range = !value || /^0x[0-9a-f]{40}$/.test(query)
  if ((range && page !== "1") || (!range && before !== null)) return undefined
  return {query, before:before === null ? undefined : BigInt(before), page:Number(page)}
}

export function locationQuery(hash: string) {
  if (hash === explorerPath) return ""
  if (hash.startsWith(explorerPath + "/")) return hash.slice(explorerPath.length + 1)
  if (hash.startsWith(explorerPath + "?")) return hash.slice(explorerPath.length)
  return undefined
}
