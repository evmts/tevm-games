/**
 * The JavaScript boundary of the raylib stage.
 *
 * The drawing code is Zig (`renderer/arcade.zig`) calling the raylib C
 * library, linked by Emscripten into `public/raylib/arcade.mjs` and
 * `arcade.wasm` (`scripts/build-renderer.mjs`). This module owns the canvas,
 * feeds the renderer scalars, and turns pointer and key input into picks. It
 * holds no game state and knows no rules.
 *
 * raylib keeps one window per program instance, so each stage instantiates
 * the compiled module once with its own canvas. The module is fetched,
 * checked against its build pin and compiled a single time.
 *
 * Rendering is on demand: a frame is drawn only after an update, a resize, a
 * hover change or while a short transition runs. `dispose` closes the raylib
 * window and releases the listeners, the observer and the WebGL context.
 */
import { rendererScript, rendererWasm } from "virtual:arcade-pins"
import { fetchPinned } from "../../runtime/pinned.mjs"
import type { GameKind } from "../port.ts"

/** An authored scene: `0x` then one to 128 records of eight bytes. */
const SCENE = /^0x(?:[0-9a-fA-F]{16}){1,128}$/

export interface StageInput {
  /** `authored` draws `scene`. Its picks are record indexes, not move bytes. */
  readonly game: GameKind | "authored"
  /** Authored: the scene bytes as hex. */
  readonly scene?: string
  /** Authored: the seat whose records may be picked. -1 allows both seats. */
  readonly seat?: number
  /** Lines: nine cells, 0 empty or seat + 1. */
  readonly cells: ReadonlyArray<number>
  /** Takeaway: items left and the size of the opening pile. */
  readonly remaining: number
  readonly total: number
  /** Move bytes the player may pick right now. */
  readonly options: ReadonlyArray<number>
}

export interface StageHandle {
  update(input: StageInput): void
  /** Re-read the design tokens after a theme change. */
  restyle(): void
  dispose(): void
}

/** The exports of `renderer/arcade.zig`. */
interface Renderer {
  _stage_open(width: number, height: number): number
  _stage_resize(width: number, height: number): void
  _stage_palette(board: number, line: number, seat0: number, seat1: number, accent: number): void
  _stage_lines(cells: number, options: number, now: number, animate: number): void
  _stage_takeaway(remaining: number, total: number, options: number, now: number, animate: number): void
  _stage_scene_item(index: number, a: number, b: number): void
  _stage_scene(count: number): void
  _stage_pick(x: number, y: number): number
  _stage_hover(move: number): void
  _stage_draw(now: number): number
  _stage_close(): void
}

type ReceiveInstance = (instance: WebAssembly.Instance, module: WebAssembly.Module) => unknown

interface FactoryOptions {
  readonly canvas: HTMLCanvasElement
  readonly print: (text: string) => void
  readonly printErr: (text: string) => void
  readonly instantiateWasm: (imports: WebAssembly.Imports, receive: ReceiveInstance) => object
}

type Factory = (options: FactoryOptions) => Promise<Renderer>

interface Runtime {
  readonly factory: Factory
  readonly wasm: WebAssembly.Module
}

const CANVAS_STYLE = "display:block;width:100%;height:100%;touch-action:manipulation"

let runtime: Promise<Runtime> | null = null

/**
 * Imports the Emscripten factory from bytes that match its pin.
 *
 * The module lives in `public/`, which Vite serves but does not bundle, so no bundled import
 * covers it. Importing the verified bytes from a blob leaves no second fetch between the check
 * and the execution. The factory resolves nothing against its own URL: the stage hands it the
 * compiled wasm through `instantiateWasm`.
 */
const importPinned = async (url: URL, pin: string): Promise<{ readonly default: Factory }> => {
  const source = URL.createObjectURL(new Blob([await fetchPinned(url, pin)], { type: "text/javascript" }))
  try {
    return await import(/* @vite-ignore */ source)
  } finally {
    URL.revokeObjectURL(source)
  }
}

/**
 * Fetches the Emscripten factory and compiles the wasm once for all stages. Both are checked
 * against the pins compiled into this bundle before any of their code runs. A mismatch rejects,
 * and the table falls back to its accessible controls.
 */
const loadRuntime = (): Promise<Runtime> => {
  if (runtime !== null) return runtime
  const base = new URL(`${import.meta.env.BASE_URL}raylib/`, location.href)
  const loading = (async (): Promise<Runtime> => {
    const script = importPinned(new URL("arcade.mjs", base), rendererScript)
    const binary = fetchPinned(new URL("arcade.wasm", base), rendererWasm).then((bytes) => WebAssembly.compile(bytes))
    const [{ default: factory }, wasm] = await Promise.all([script, binary])
    return { factory, wasm }
  })()
  runtime = loading
  // A failed load is retried by the next stage.
  loading.catch(() => {
    if (runtime === loading) runtime = null
  })
  return loading
}

const instantiate = ({ factory, wasm }: Runtime, canvas: HTMLCanvasElement): Promise<Renderer> =>
  new Promise((resolve, reject) => {
    factory({
      canvas,
      print: () => {},
      printErr: () => {},
      instantiateWasm: (imports, receive) => {
        WebAssembly.instantiate(wasm, imports).then((instance) => receive(instance, wasm), reject)
        return {}
      }
    }).then(resolve, reject)
  })

/**
 * Runs `open` with `addEventListener` disabled on the window, the document
 * and the canvas.
 *
 * raylib's web platform and Emscripten's GLFW register their own input
 * listeners while the window opens. Those cancel Tab, Backspace, wheel and
 * touch defaults for the whole page, which would break keyboard navigation
 * and scrolling around the stage. The stage reads input through the
 * listeners below instead, so none of them are wanted.
 */
const openQuietly = (canvas: HTMLCanvasElement, open: () => number): number => {
  const targets: ReadonlyArray<EventTarget> = [window, document, canvas]
  const listeners = targets.map(target => Object.getOwnPropertyDescriptor(target, "addEventListener"))
  const pageTitle = document.title
  for (const target of targets) target.addEventListener = () => {}
  try {
    return open()
  } finally {
    // GLFW sets the window title even when it creates an embedded canvas.
    document.title = pageTitle
    targets.forEach((target, index) => {
      const original = listeners[index]
      if (original) Object.defineProperty(target, "addEventListener", original)
      else Reflect.deleteProperty(target, "addEventListener")
    })
  }
}

/** Resolves any CSS colour to 0xRRGGBB with a 2D canvas. */
const colourReader = (): ((value: string, fallback: number) => number) => {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
  return (value, fallback) => {
    if (context === null || value === "") return fallback
    context.fillStyle = "#" + fallback.toString(16).padStart(6, "0")
    context.fillStyle = value
    context.fillRect(0, 0, 1, 1)
    const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data
    return (red << 16) | (green << 8) | blue
  }
}

const packCells = (cells: ReadonlyArray<number>): number => {
  let packed = 0
  for (let index = 0; index < 9; index += 1) packed |= ((cells[index] ?? 0) & 3) << (index * 2)
  return packed
}

const optionMask = (options: ReadonlyArray<number>): number => {
  let mask = 0
  for (const move of options) if (Number.isInteger(move) && move >= 0 && move < 32) mask |= 1 << move
  return mask
}

/**
 * Feeds an authored scene to the renderer as two words per record. A record
 * of a seat that may not move here is sent as decorative, so it is drawn but
 * never picked.
 */
const feedScene = (renderer: Renderer, scene: string, seat: number): void => {
  const count = SCENE.test(scene) ? (scene.length - 2) / 16 : 0
  for (let index = 0; index < count; index += 1) {
    const at = 2 + index * 16
    const tail = parseInt(scene.slice(at + 8, at + 16), 16)
    const owner = (tail >>> 8) & 0xff
    const open = owner < 2 && (seat < 0 || owner === seat)
    renderer._stage_scene_item(index, parseInt(scene.slice(at, at + 8), 16) | 0, (open ? tail : tail | 0xff00) | 0)
  }
  renderer._stage_scene(count)
}

const releaseContext =(canvas: HTMLCanvasElement): void => {
  // `getContext` returns the existing context for the kind raylib created and
  // `null` for the other one.
  const context = canvas.getContext("webgl2") ?? canvas.getContext("webgl")
  context?.getExtension("WEBGL_lose_context")?.loseContext()
  canvas.width = 0
  canvas.height = 0
  canvas.remove()
}

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.matches("input, textarea, select"))

/**
 * Creates a stage inside `host`'s shadow root.
 *
 * Resolves to `null` when the renderer cannot load, when WebGL is not
 * available, or when `wanted` says the host went away while loading. The
 * accessible controls next to the stage work in every case.
 *
 * `onPick` receives a move byte from a canvas click or from a digit key
 * pressed inside the table. For an authored scene it receives the index of
 * the clicked record. The caller routes it to the accessible control.
 */
export const createStage = async (
  host: HTMLElement,
  onPick: (move: number) => void,
  wanted: () => boolean = () => true
): Promise<StageHandle | null> => {
  const loaded = await loadRuntime()
  if (!wanted()) return null

  const canvas = document.createElement("canvas")
  canvas.setAttribute("aria-hidden", "true")
  canvas.style.cssText = CANVAS_STYLE

  const measure = (): readonly [number, number] => {
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    return [Math.round(host.clientWidth * ratio), Math.round(host.clientHeight * ratio)]
  }

  let renderer: Renderer
  try {
    renderer = await instantiate(loaded, canvas)
  } catch {
    return null
  }
  // Everything below is synchronous, so the host cannot change under it.
  if (!wanted()) return null

  const [startWidth, startHeight] = measure()
  let opened = 0
  try {
    opened = openQuietly(canvas, () => renderer._stage_open(Math.max(startWidth, 1), Math.max(startHeight, 1)))
  } catch {
    opened = 0
  }
  if (opened !== 1) {
    releaseContext(canvas)
    return null
  }
  // GLFW pins the canvas CSS size to its pixel size. The host sets the size.
  canvas.style.cssText = CANVAS_STYLE

  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" })
  shadow.replaceChildren(canvas)

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)")
  const readColour = colourReader()

  let current: StageInput | null = null
  let hovered: number | null = null
  let frame = 0
  let disposed = false

  const draw = (now: number): void => {
    frame = 0
    if (disposed) return
    if (renderer._stage_draw(now) === 1) invalidate()
  }

  const invalidate = (): void => {
    if (frame === 0 && !disposed) frame = requestAnimationFrame(draw)
  }

  const applyPalette = (): void => {
    const css = getComputedStyle(host)
    const token = (name: string, fallback: number): number =>
      readColour(css.getPropertyValue(name).trim(), fallback)
    renderer._stage_palette(
      token("--stage-board", 0xdadcda),
      token("--stage-line", 0x9b9f9c),
      token("--seat-0", 0x545b5b),
      token("--seat-1", 0x232525),
      token("--accent", 0xc2512b)
    )
  }

  const setHover = (move: number | null): void => {
    if (move === hovered) return
    hovered = move
    renderer._stage_hover(move ?? -1)
    canvas.style.cursor = move === null ? "default" : "pointer"
    invalidate()
  }

  const locate = (event: MouseEvent): number | null => {
    const rect = canvas.getBoundingClientRect()
    if (current === null || rect.width === 0 || rect.height === 0) return null
    const move = renderer._stage_pick(
      ((event.clientX - rect.left) / rect.width) * canvas.width,
      ((event.clientY - rect.top) / rect.height) * canvas.height
    )
    return move < 0 ? null : move
  }

  const onMove = (event: PointerEvent): void => setHover(locate(event))
  const onLeave = (): void => setHover(null)
  const onClick = (event: MouseEvent): void => {
    const move = locate(event)
    if (move !== null) onPick(move)
  }
  // Digits pick a move from anywhere in the table: a cell (1 to 9) in Lines,
  // an amount to take in Takeaway.
  const onKey = (event: KeyboardEvent): void => {
    if (current === null || event.defaultPrevented || event.repeat) return
    if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return
    if (current.game === "authored" || !/^[1-9]$/.test(event.key)) return
    const digit = Number(event.key)
    const move = current.game === "lines" ? digit - 1 : digit
    if (!current.options.includes(move)) return
    event.preventDefault()
    onPick(move)
  }
  const table = host.closest<HTMLElement>("[data-table]")
  canvas.addEventListener("pointermove", onMove)
  canvas.addEventListener("pointerleave", onLeave)
  canvas.addEventListener("click", onClick)
  table?.addEventListener("keydown", onKey)

  const fit = (): void => {
    if (disposed) return
    const [width, height] = measure()
    if (width === 0 || height === 0) return
    if (width !== canvas.width || height !== canvas.height) {
      renderer._stage_resize(width, height)
      canvas.style.cssText = CANVAS_STYLE
      canvas.style.cursor = hovered === null ? "default" : "pointer"
    }
    invalidate()
  }
  const resize = new ResizeObserver(fit)
  resize.observe(host)
  applyPalette()
  fit()

  return {
    update(input) {
      if (disposed) return
      const animate = reducedMotion.matches ? 0 : 1
      const options = optionMask(input.options)
      if (input.game === "authored") {
        feedScene(renderer, input.scene ?? "", input.seat ?? -1)
      } else if (input.game === "lines") {
        renderer._stage_lines(packCells(input.cells), options, performance.now(), animate)
      } else {
        renderer._stage_takeaway(
          Math.trunc(input.remaining) || 0,
          Math.trunc(input.total) || 0,
          options,
          performance.now(),
          animate
        )
      }
      current = input
      hovered = null
      canvas.style.cursor = "default"
      invalidate()
    },
    restyle() {
      if (disposed) return
      applyPalette()
      invalidate()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (frame !== 0) cancelAnimationFrame(frame)
      resize.disconnect()
      canvas.removeEventListener("pointermove", onMove)
      canvas.removeEventListener("pointerleave", onLeave)
      canvas.removeEventListener("click", onClick)
      table?.removeEventListener("keydown", onKey)
      try {
        renderer._stage_close()
      } catch {
        // The context is released below either way.
      }
      releaseContext(canvas)
    }
  }
}
