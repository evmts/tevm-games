// Compiles the kernel and the original Thaw games with the repo's pinned Zig 0.16.0. Output goes to
// out/ next to this file, or to $PORT_OUT. Nothing here touches generated/games.json.
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const here = fileURLToPath(new URL(".", import.meta.url))
export const out = process.env.PORT_OUT || join(here, "out")
const zig = process.env.ZIG || "zig"
const version = execFileSync(zig, ["version"], { encoding: "utf8" }).trim()
if (version !== "0.16.0") throw new Error("Zig 0.16.0 is required, found " + version)
mkdirSync(out, { recursive: true })

const compile = (source, name, flags) => execFileSync(zig, ["build-exe", join(here, source),
  "-target", "wasm32-freestanding", "-fno-entry", "-fstrip", "--cache-dir", join(out, "cache"),
  "--global-cache-dir", join(out, "cache"), "-femit-bin=" + join(out, name), ...flags], { cwd: out, stdio: "inherit" })

const exported = names => names.map(name => "--export=" + name)
// The same flags as scripts/compile-games.mjs, so the shipped interpreter accepts the module.
for (const name of ["thaw-5x2", "thaw-4x3", "thaw-5x5"]) compile("games/" + name + ".zig", name + ".wasm", [
  "-mcpu=mvp", "-O", "ReleaseSmall", ...exported(["game_abi", "game_buffer", "game_initial", "game_step", "game_result"]),
  "--export-memory", "--initial-memory=131072", "--max-memory=131072", "--stack", "16384"])
for (const name of ["kernel-linked", "kernel-host"]) compile("src/" + name + ".zig", name + ".wasm",
  ["-O", "ReleaseFast", "-rdynamic", "--stack", "65536"])
// Test-only games, one per kind. See test/probes.zig.
for (const kind of ["tally", "bulk", "crash", "spin", "cycle", "stuck", "both", "wide", "sneaky"]) {
  const options = join(out, "options-" + kind + ".zig")
  writeFileSync(options, "pub const Kind = enum { tally, bulk, crash, spin, cycle, stuck, both, wide, sneaky };\npub const kind: Kind = ." + kind + ";\n")
  execFileSync(zig, ["build-exe", "-target", "wasm32-freestanding", "-mcpu=mvp" + (kind === "bulk" ? "+bulk_memory+bulk_memory_opt" : ""), "-O", "ReleaseSmall",
    "--dep", "options", "-Mroot=" + join(here, "test/probes.zig"), "-Moptions=" + options, "-fno-entry", "-fstrip",
    ...exported(["game_abi", "game_buffer", "game_initial", "game_step", "game_result"]),
    "--export-memory", "--initial-memory=131072", "--max-memory=131072", "--stack", "16384",
    "--cache-dir", join(out, "cache"), "--global-cache-dir", join(out, "cache"), "-femit-bin=" + join(out, "probe-" + kind + ".wasm")], { cwd: out, stdio: "inherit" })
}
