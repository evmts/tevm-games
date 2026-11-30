import { execFileSync } from "node:child_process"
import { access, mkdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Both Effect 4 libraries are currently available as built first-party checkouts.
// Pack the public package contents so all libraries resolve the same Effect runtime.
const out = fileURLToPath(new URL("../.packages/", import.meta.url))
const inputs = [
  ["TEVM_EFFECT_DIR", "@tevm/effect", "0.1.0", "wasm/zevm-call.wasm"],
  ["VOLTAIRE_EFFECT_DIR", "voltaire-effect", "2.0.0", "dist/crypto/Eip712.js"]
]
await mkdir(out, { recursive: true })
for (const [variable, name, version, artifact] of inputs) {
  if (!process.env[variable]) throw new Error("Set " + variable + " to the built " + name + " package directory.")
  const directory = resolve(process.env[variable])
  const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"))
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error("Expected " + name + "@" + version + " at " + directory)
  }
  await access(join(directory, "dist/index.js"))
  await access(join(directory, artifact))
  execFileSync("npm", ["pack", directory, "--ignore-scripts", "--pack-destination", out, "--silent"], {
    stdio: "inherit"
  })
}
// pnpm replaces the chain package's workspace specifiers when publishing.
const chain = process.env.SMITHERS_CHAIN_DIR || fileURLToPath(new URL("../../smithers/packages/smithers/agent/chain/", import.meta.url))
const chainManifest = JSON.parse(await readFile(join(chain, "package.json"), "utf8"))
if (chainManifest.name !== "@smthrs/chain" || chainManifest.version !== "0.1.0") throw new Error("Expected @smthrs/chain@0.1.0")
execFileSync("pnpm", ["pack", "--pack-destination", out], { cwd: chain, stdio: "inherit" })
