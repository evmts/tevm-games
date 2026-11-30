// Subresource pins for bytes a JavaScript host fetches before it executes them.
// A pin is "sha384-" followed by the base64 SHA-384 of the exact built bytes, the same
// text a browser reads from an `integrity` attribute. See docs/integrity.md.

const PIN = /^sha384-[A-Za-z0-9+/]{64}$/

/** The fetched bytes do not match the pin, or there is no usable pin to check them against. */
export class IntegrityError extends Error {
  constructor(resource, reason) {
    super("Integrity check failed for " + resource + ": " + reason + ".")
    this.name = "IntegrityError"
    this.resource = String(resource)
  }
}

export function isPin(value) {
  return typeof value === "string" && PIN.test(value)
}

/** The pin of `bytes`. Web Crypto exists in browsers on secure origins, in Node and in Workers. */
export async function pinOf(bytes) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new IntegrityError("this page", "Web Crypto is unavailable on an insecure origin")
  const hash = new Uint8Array(await subtle.digest("SHA-384", bytes))
  let text = ""
  for (const byte of hash) text += String.fromCharCode(byte)
  return "sha384-" + btoa(text)
}

/**
 * Fetches `url` and returns its bytes only when they match `pin`.
 *
 * A mismatch is retried once past the HTTP cache, which repairs a stale or poisoned cache
 * entry. A second mismatch throws `IntegrityError`. The bytes are never returned unverified.
 */
export async function fetchPinned(url, pin, fetcher = globalThis.fetch) {
  if (!isPin(pin)) throw new IntegrityError(url, "the build recorded no pin")
  for (const cache of ["default", "reload"]) {
    const response = await fetcher(url, { cache })
    if (!response.ok) throw new Error(String(url) + " is unavailable: HTTP " + response.status + ".")
    const bytes = await response.arrayBuffer()
    if (await pinOf(bytes) === pin) return bytes
  }
  throw new IntegrityError(url, "the bytes differ from the build")
}
