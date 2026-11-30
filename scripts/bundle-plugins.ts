import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"
import vibelang from "vibelang-vite"

// The Voltaire crypto barrel constructs every service, including native HD wallets.
// Our web and Worker bundles only need its published EIP-712 implementation.
const eip712 = fileURLToPath(new URL("Eip712.js", import.meta.resolve("voltaire-effect/crypto")))
const eip712Entry: Plugin = {
  name: "voltaire-eip712",
  enforce: "pre",
  resolveId(id) { if (id === "voltaire-effect/crypto") return "\0arcade-eip712" },
  load(id) {
    if (id !== "\0arcade-eip712") return
    const entry = JSON.stringify(eip712)
    return "export * as Eip712 from " + entry + "; export { Eip712Live } from " + entry
  }
}
export const plugins = [vibelang(), eip712Entry]
