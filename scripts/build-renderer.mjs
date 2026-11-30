// Builds the raylib stage: public/raylib/arcade.mjs + arcade.wasm.
//
//   RAYLIB_SRC=/path/to/raylib-5.5 node scripts/build-renderer.mjs
//
// Needs `emcc`, `emar` and `zig` on PATH (override with EMCC, EMAR, ZIG).
// RAYLIB_SRC is the root of a raylib 5.5 source tree.
//
// Steps:
//   1. emcc compiles the raylib C sources for PLATFORM_WEB into libraylib.a.
//   2. zig compiles renderer/arcade.zig to a wasm32-freestanding object.
//   3. emcc links both into an ES module factory (MODULARIZE + EXPORT_ES6).
//
// Intermediate files live in a temporary directory. The C sources compile
// with relative paths from inside the raylib tree, so the output does not
// depend on where the tree or this repository sits on disk.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const RAYLIB_VERSION = "5.5"
const root = fileURLToPath(new URL("../", import.meta.url))
const emcc = process.env.EMCC ?? "emcc"
const emar = process.env.EMAR ?? "emar"
const zig = process.env.ZIG ?? "zig"

// raudio is left out: the stage plays no sound and nothing references it.
const modules = ["rcore", "rshapes", "rtextures", "rtext", "rmodels", "utils"]

const exported = [
  "stage_open",
  "stage_resize",
  "stage_palette",
  "stage_lines",
  "stage_takeaway",
  "stage_scene_item",
  "stage_scene",
  "stage_pick",
  "stage_hover",
  "stage_draw",
  "stage_close"
]

const run = (command, args, cwd = root) => {
  try {
    execFileSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"] })
  } catch (cause) {
    if (cause?.code === "ENOENT") throw new Error(`${command} is not on PATH`)
    throw new Error(`${command} ${args.join(" ")} failed`)
  }
}

const raylib = process.env.RAYLIB_SRC
if (!raylib) throw new Error("Set RAYLIB_SRC to the root of the raylib 5.5 source tree.")
const sources = join(raylib, "src")
const header = await readFile(join(sources, "raylib.h"), "utf8").catch(() => {
  throw new Error(`${join(sources, "raylib.h")} not found. RAYLIB_SRC must be the raylib repository root.`)
})
const version = /#define\s+RAYLIB_VERSION\s+"([^"]+)"/.exec(header)?.[1]
if (version !== RAYLIB_VERSION) {
  throw new Error(`raylib ${RAYLIB_VERSION} is required; RAYLIB_SRC holds ${version ?? "an unknown version"}.`)
}

const work = await mkdtemp(join(tmpdir(), "arcade-renderer-"))
try {
  // 1. raylib static library for PLATFORM_WEB (WebGL 1 through GLES2).
  const objects = []
  for (const name of modules) {
    const object = join(work, name + ".o")
    run(emcc, [
      "-c", name + ".c", "-o", object,
      "-Os", "-w", "-std=gnu99", "-D_GNU_SOURCE", "-fno-strict-aliasing",
      "-DPLATFORM_WEB", "-DGRAPHICS_API_OPENGL_ES2",
      "-I.", "-Iexternal/glfw/include"
    ], sources)
    objects.push(object)
  }
  const library = join(work, "libraylib.a")
  run(emar, ["rcs", library, ...objects])

  // 2. The Zig graphics code. `mvp` keeps the object inside the feature set
  // every Emscripten release links and optimises.
  const stage = join(work, "arcade.o")
  run(zig, [
    "build-obj", join(root, "renderer/arcade.zig"),
    "-target", "wasm32-freestanding", "-mcpu=mvp",
    "-O", "ReleaseSmall",
    "--cache-dir", join(work, "zig-cache"),
    "-femit-bin=" + stage
  ], work)

  // 3. Final link. No main loop: the page calls stage_draw when something changed.
  const out = join(root, "public/raylib")
  await mkdir(out, { recursive: true })
  run(emcc, [
    stage, library,
    "-o", join(out, "arcade.mjs"),
    "-Os", "--no-entry",
    "-sMODULARIZE=1", "-sEXPORT_ES6=1", "-sEXPORT_NAME=createArcade",
    "-sENVIRONMENT=web",
    "-sUSE_GLFW=3",
    "-sGL_ENABLE_GET_PROC_ADDRESS=1",
    "-sALLOW_MEMORY_GROWTH=0",
    "-sEXPORTED_FUNCTIONS=" + exported.map((name) => "_" + name).join(",")
  ])

  // Attribution travels with the binaries.
  await copyFile(join(raylib, "LICENSE"), join(out, "LICENSE-raylib.txt"))
  await copyFile(join(root, "renderer/NOTICE.txt"), join(out, "NOTICE.txt"))

  for (const name of ["arcade.mjs", "arcade.wasm"]) {
    const path = join(out, name)
    const digest = createHash("sha256").update(await readFile(path)).digest("hex")
    console.log(`public/raylib/${name}  ${(await stat(path)).size} bytes  sha256 ${digest}`)
  }
} finally {
  await rm(work, { recursive: true, force: true })
}
