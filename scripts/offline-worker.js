// The body of dist/sw.js. scripts/offline-shell.mjs puts two constants above it:
//   cacheName  the cache of this build
//   pins       { "/path": "sha384-…" } of every file of the offline shell; "/" is index.html
//
// The pins are part of this script, which the browser fetches over HTTPS and compares byte for
// byte on every update check. No manifest is fetched. Bytes that do not match their pin are
// never cached and never served.

const pinOf = async bytes => {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-384", bytes))
  let text = ""
  for (const byte of hash) text += String.fromCharCode(byte)
  return "sha384-" + btoa(text)
}

const verified = (bytes, headers) => {
  const out = {
    "content-type": headers.get("content-type") || "application/octet-stream",
    "x-content-type-options": "nosniff"
  }
  for (const name of ["content-security-policy", "referrer-policy"]) {
    const value = headers.get(name)
    if (value) out[name] = value
  }
  return new Response(bytes, { headers: out })
}

/** The verified response for `key` from the network. Rejects on any status or byte difference. */
const fromNetwork = async (key, cache) => {
  const response = await fetch(key, { cache, credentials: "same-origin" })
  if (!response.ok) throw new Error(key + ": HTTP " + response.status)
  const bytes = await response.arrayBuffer()
  if (await pinOf(bytes) !== pins[key]) throw new Error(key + ": the bytes differ from this release")
  return verified(bytes, response.headers)
}

const blocked = key => new Response(
  "Arcade did not load " + key + " because it could not be verified against this release. Reconnect and reload.",
  { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }
)

/**
 * A cache hit is hashed again before it is served. A changed or missing entry is dropped and
 * restored from the network when the network still serves this release. Otherwise the request
 * fails. It never falls back to unverified bytes.
 */
const serve = async key => {
  const cache = await caches.open(cacheName)
  const hit = await cache.match(key)
  if (hit) {
    const bytes = await hit.arrayBuffer()
    if (await pinOf(bytes) === pins[key]) return verified(bytes, hit.headers)
    await cache.delete(key)
  }
  try {
    const fresh = await fromNetwork(key, "reload")
    await cache.put(key, fresh.clone())
    return fresh
  } catch {
    return blocked(key)
  }
}

// Installation is all or nothing. One mismatch rejects it, so this worker never activates and
// the previous worker keeps serving its own verified cache.
self.addEventListener("install", event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName)
  try {
    await Promise.all(Object.keys(pins).map(async key => cache.put(key, await fromNetwork(key, "no-cache"))))
  } catch (error) {
    await caches.delete(cacheName)
    throw error
  }
  await self.skipWaiting()
})()))

self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith("tevm-arcade-") && key !== cacheName) await caches.delete(key)
  }
  await self.clients.claim()
})()))

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url)
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return
  // An invitation page is index.html with another preview (src/invite.ts). Here it is the pinned page.
  const page = url.pathname === "/index.html" || /^\/play\/(?:lines|takeaway|volley)$/.test(url.pathname)
  const key = page ? "/" : url.pathname
  if (!Object.hasOwn(pins, key) || (url.search && key !== "/")) return
  event.respondWith(serve(key))
})
