/**
 * How many free tables one network may open. Opening is the only request that creates storage and
 * needs no table link, so it is the only one counted. Joining, moving and watching are never refused.
 * Cloudflare counts per location and approximately. That is enough to stop a script.
 */
export const OPENINGS = { limit: 20, period: 60 } as const

/** One IPv6 customer holds at least a /64, so its addresses count together. An IPv4 address counts alone. */
export function networkOf(address: string): string {
  if (!address.includes(":")) return address
  const [head = "", tail] = address.toLowerCase().split("::")
  const left = head === "" ? [] : head.split(":")
  const right = tail ? tail.split(":") : []
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, "")).join(":") + "::/64"
}

/** The refusal for a network that opened too many tables, or null when it may open another. */
export async function refuseOpening(request: Request, limiter: RateLimit): Promise<Response | null> {
  const { success } = await limiter.limit({ key: networkOf(request.headers.get("CF-Connecting-IP") ?? "local") })
  return success ? null : Response.json(
    { code: "too-many-tables", message: "Too many tables were opened from your network. Wait a minute, then try again." },
    { status: 429, headers: { "access-control-allow-origin": "*", "cache-control": "no-store", "retry-after": String(OPENINGS.period) } }
  )
}
