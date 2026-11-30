/**
 * The pins of the artifacts that scripts fetch themselves. `scripts/integrity.mjs` hashes
 * them at build time and compiles them into the bundle, which `index.html` pins in turn.
 * Each is "sha384-" followed by the base64 SHA-384 of the built file.
 */
declare module "virtual:arcade-pins" {
  /** `runtime/wasmi.wasm`, the interpreter that runs every game module. */
  export const interpreter: string
  /** `public/raylib/arcade.mjs`, the Emscripten factory of the renderer. */
  export const rendererScript: string
  /** `public/raylib/arcade.wasm`, the renderer. */
  export const rendererWasm: string
}
