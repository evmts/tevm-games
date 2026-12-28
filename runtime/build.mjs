import { execFileSync } from "node:child_process"
import { copyFileSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Builds runtime/wasmi.wasm: the tevm-game-runtime crate for wasm32-unknown-unknown.
// The browser, the Node agent and the Worker load this one file. The SP1 guest links the
// same crate as a Rust library, so all four interpret a game with the same pinned wasmi.
//
//   node runtime/build.mjs          build and check
//   node runtime/build.mjs --check  check the existing runtime/wasmi.wasm only
const here = new URL("./", import.meta.url)
const output = new URL("wasmi.wasm", here)
const target = "wasm32-unknown-unknown"
// Cargo's output, set only when this run builds. It replaces `output` once the checks pass.
let built

if (!process.argv.includes("--check")) {
  const manifest = fileURLToPath(new URL("Cargo.toml", here))
  const pin = /^wasmi = \{ version = "=0\.40\.0"/m
  if (!pin.test(readFileSync(manifest, "utf8"))) throw new Error("runtime/Cargo.toml must pin wasmi to =0.40.0.")
  const targetDir = resolve(process.env.CARGO_TARGET_DIR || fileURLToPath(new URL("target/",here)))
  execFileSync(process.env.CARGO || "cargo", [
    "build", "--release", "--lib", "--target", target, "--manifest-path", manifest, "--target-dir", targetDir, "--locked"
  ], { stdio: "inherit" })
  if (!/^name = "wasmi"\nversion = "0\.40\.0"$/m.test(readFileSync(new URL("Cargo.lock", here), "utf8"))) {
    throw new Error("Cargo.lock does not resolve wasmi to 0.40.0.")
  }
  built = resolve(targetDir, target, "release/tevm_game_runtime.wasm")
}

const bytes = readFileSync(built ?? output)
const module = new WebAssembly.Module(bytes)
const imports = WebAssembly.Module.imports(module)
if (imports.length) throw new Error("wasmi.wasm must have no imports, found " + imports.map(item => item.module + "." + item.name).join(", "))
const exported = new Set(WebAssembly.Module.exports(module).map(item => item.name))
for (const name of ["memory", "runtime_abi", "runtime_module", "runtime_state", "runtime_data", "runtime_output", "runtime_run"]) {
  if (!exported.has(name)) throw new Error("wasmi.wasm does not export " + name + ".")
}
if (built) copyFileSync(built, output)
console.log("runtime/wasmi.wasm: " + bytes.length + " bytes")
