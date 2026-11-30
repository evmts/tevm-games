/** "sha384-" followed by the base64 SHA-384 of the exact built bytes. */
export type Pin = string

/** The fetched bytes do not match the pin, or there is no usable pin to check them against. */
export declare class IntegrityError extends Error {
  readonly resource: string
  constructor(resource: unknown, reason: string)
}

export declare function isPin(value: unknown): value is Pin
export declare function pinOf(bytes: ArrayBuffer | Uint8Array): Promise<Pin>

/** Returns the bytes of `url` only when they match `pin`. Throws `IntegrityError` otherwise. */
export declare function fetchPinned(
  url: string | URL,
  pin: Pin,
  fetcher?: (url: string | URL, init: { cache: "default" | "reload" }) => Promise<Response>
): Promise<ArrayBuffer>
