import routing from "../deploy/domain/vercel.json" with {type:"json"}
const productionWorkerOrigin = new URL(routing.rewrites[0].destination).origin
const publicSite = "https://games.tevm.sh"
/** The address people see. The site forwards to this Worker, so a request can arrive under either name. */
export const publicOrigin = (origin: string) => origin === productionWorkerOrigin ? publicSite : origin

/** Only opaque credentials cross the HTTP boundary. The sharded store never logs a request body. */
export const tokenPattern = /^[A-Za-z0-9_-]{43}$/
export const refPattern = /^ar1_([a-f0-9]{32})[A-Za-z0-9_-]{43}$/
const encoder = new TextEncoder()
const bytes64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
/** Fixed-length SHA-256/base64url comparisons follow the Smithers attach verifier. */
export function equalDigest(left:string, right:string) {
  let diff=left.length ^ right.length
  for(let i=0;i<43;i++) diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0)
  return diff===0
}
export const randomToken = () => bytes64(crypto.getRandomValues(new Uint8Array(32)))
export const digest = async (text: string) => bytes64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))))
export async function ownerId(token: string) {
  const result = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode("arcade.conversation.id.v1:" + token)))
  return Array.from(result.subarray(0, 16), n => n.toString(16).padStart(2, "0")).join("")
}
export class ConversationError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
export function reject(status: number, message: string): never { throw new ConversationError(status, message) }
export function requiredString(input: unknown, max: number, name: string) {
  if (typeof input !== "string" || !input.trim() || input.length > max) reject(400, "Invalid " + name)
  return input
}
export function fields(input: unknown, allowed: readonly string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) reject(400, "Expected a JSON object")
  const record = input as Record<string, unknown>
  if (Object.keys(record).some(key => !allowed.includes(key))) reject(400, "Unknown field")
  return record
}
export function bearer(headers: Headers) {
  const value = headers.get("authorization") ?? ""
  if (!value.startsWith("Bearer ") || !tokenPattern.test(value.slice(7))) reject(401, "Bearer credential required")
  return value.slice(7)
}
export async function readBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") reject(415, "Use application/json")
  const max = 24 * 1024
  if (Number(request.headers.get("content-length")) > max) reject(413, "Request too large")
  const reader = request.body?.getReader()
  if (!reader) reject(400, "Expected a JSON object")
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > max) { await reader.cancel(); reject(413, "Request too large") }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
    try { return JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes)) }
    catch { reject(400, "Invalid JSON") }
  } finally { reader.releaseLock() }
}
export const json = (data: unknown, status = 200) => Response.json(data, {status, headers:{"Cache-Control":"no-store", "X-Content-Type-Options":"nosniff"}})
export function errorResponse(error: unknown) {
  return error instanceof ConversationError ? json({error:error.message}, error.status) : json({error:"Conversation service unavailable"}, 500)
}
function withCors(request: Request, response: Response) {
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", "no-store")
  headers.set("Vary", "Origin")
  const origin = request.headers.get("origin")
  if (origin !== null) headers.set("Access-Control-Allow-Origin", origin)
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, MCP-Protocol-Version, Last-Event-ID")
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
  return new Response(response.body,{status:response.status,headers})
}
export function conversationPath(path: string) {
  return path === "/api/conversations" || path.startsWith("/api/conversations/") || path.startsWith("/api/attach/")
}
export async function routeConversation(request: Request, namespace: DurableObjectNamespace): Promise<Response> {
  const started = Date.now()
  const url = new URL(request.url)
  const origin = request.headers.get("origin")
  const appOrigin = publicOrigin(url.origin)
  if (origin !== null && origin !== url.origin && origin !== appOrigin && origin !== "tevm-game://local" && origin !== "null") return json({error:"Origin is not allowed"}, 403)
  let response: Response
  try {
    if (request.method === "OPTIONS") return withCors(request, new Response(null,{status:204}))
    if (request.method !== "GET" && request.method !== "POST") reject(405,"Unsupported method")
    const path = url.pathname.replace(/\/$/, "")
    const match = /^\/api\/conversations\/([a-f0-9]{32})(?:\/(turns|pair|consent|revoke|cancel|mcp))?$/.exec(path)
    const attach = /^\/api\/attach\/(start|exchange)$/.exec(path)
    const create = path === "/api/conversations"
    if (!create && !attach && !match) reject(404,"Not found")
    if (request.method === "GET" ? !match || match[2] : match && !match[2]) reject(405,"Unsupported method")
    const credential = attach ? null : bearer(request.headers)
    const body = request.method === "POST" ? await readBody(request) : null
    let id = match?.[1]
    if (create) { fields(body,[]); id = await ownerId(credential!) }
    if (attach) {
      const ref = (body && typeof body === "object" ? (body as Record<string,unknown>).attachRef : undefined)
      id = typeof ref === "string" ? refPattern.exec(ref)?.[1] : undefined
      if (!id) reject(404,"Unknown attachment")
    }
    if (!id) reject(404,"Conversation unavailable")
    const stub = namespace.get(namespace.idFromName("arcade-conversations-v1-" + id[0]))
    const ip = request.headers.get("CF-Connecting-IP") ?? "local"
    // Fixed shards bound object creation even if an anonymous client supplies millions of distinct IDs.
    const result = await stub.fetch("https://conversation.internal/dispatch", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({
        id, op:create ? "create" : attach ? attach[1] : match?.[2] || "read", credential,
        source:(await digest("arcade.conversation.source:"+ip)).slice(0,12), origin:appOrigin, body
      })
    })
    response = withCors(request, result)
  } catch (error) { response = withCors(request, errorResponse(error)) }
  if (response.status >= 500 && response.status < 600) {
    console.error({
      event: "conversation_request_failed",
      route: url.pathname.startsWith("/api/attach/") ? "attach" : "conversations",
      status: response.status,
      durationMs: Math.max(0, Date.now() - started)
    })
  }
  return response
}
