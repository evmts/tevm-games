/**
 * Connects the raylib stage to the DOM that Effect UI renders.
 *
 * The view emits a placeholder: `<div class="stage" data-stage="lines"
 * data-cells="0,1,…" data-remaining data-total data-options>`. This module
 * watches for those placeholders, gives each one a renderer inside its
 * shadow root (so the UI's DOM diff never sees the canvas), feeds it the
 * data attributes, and disposes it when the placeholder leaves the document.
 *
 * The stage is a derived view. A pick, from a canvas click or a digit key
 * pressed inside the table, clicks the matching accessible control
 * (`[data-move="n"]` inside the same `[data-table]`), so pointer, keyboard
 * and assistive input share one path.
 *
 * An authored game emits `data-stage="authored" data-scene="0x…" data-seat`
 * instead (`src/ui/Board.vibe`). Its pick is a record index, and the control
 * is `[data-authored-pick="index"]`.
 *
 * The renderer (`/raylib/arcade.mjs` and `arcade.wasm`) loads on demand, the
 * first time a table is shown.
 */
import type { GameKind } from "../port.ts"
import type { StageHandle, StageInput } from "./stage.ts"

const ATTRIBUTES = [
  "data-stage", "data-cells", "data-remaining", "data-total", "data-options", "data-scene", "data-seat"
]

const numbers = (raw: string | null): ReadonlyArray<number> =>
  raw === null || raw === "" ? [] : raw.split(",").map(Number).filter(Number.isFinite)

const readInput = (host: HTMLElement): StageInput | null => {
  const game = host.getAttribute("data-stage")
  if (game === "authored") {
    return {
      game,
      cells: [],
      remaining: 0,
      total: 0,
      options: [],
      scene: host.getAttribute("data-scene") ?? "",
      seat: Number(host.getAttribute("data-seat") ?? -1)
    }
  }
  if (game !== "lines" && game !== "takeaway") return null
  const kind: GameKind = game
  return {
    game: kind,
    cells: numbers(host.getAttribute("data-cells")),
    remaining: Number(host.getAttribute("data-remaining") ?? 0),
    total: Number(host.getAttribute("data-total") ?? 0),
    options: numbers(host.getAttribute("data-options"))
  }
}

const pick = (host: HTMLElement, move: number): void => {
  // An authored stage reports a record index. Its control carries the seat and the move.
  const name = host.getAttribute("data-stage") === "authored" ? "data-authored-pick" : "data-move"
  const control = host.closest("[data-table]")?.querySelector<HTMLElement>(`[${name}="${move}"]`)
  control?.click()
}

/** Starts watching `root`. Call the returned function to dispose every stage. */
export const watchStages = (root: HTMLElement): (() => void) => {
  // `null` marks a host whose renderer is loading or unavailable.
  const stages = new Map<HTMLElement, StageHandle | null>()
  // The latest attach per host. A host that leaves and returns while its
  // renderer loads gets a new ticket, and the older load is dropped.
  const tickets = new WeakMap<HTMLElement, object>()
  let stopped = false

  const attach = (host: HTMLElement): void => {
    const ticket = {}
    tickets.set(host, ticket)
    stages.set(host, null)
    const wanted = (): boolean =>
      !stopped && tickets.get(host) === ticket && stages.has(host) && root.contains(host)
    void import("./stage.ts")
      .then(({ createStage }) => createStage(host, (move) => pick(host, move), wanted))
      .then(
        (stage) => {
          if (!wanted()) {
            stage?.dispose()
            return
          }
          if (stage === null) {
            host.hidden = true
            return
          }
          stages.set(host, stage)
          const input = readInput(host)
          if (input !== null) stage.update(input)
        },
        () => {
          if (wanted()) host.hidden = true
        }
      )
  }

  const scan = (): void => {
    for (const [host, stage] of stages) {
      if (!root.contains(host)) {
        stage?.dispose()
        stages.delete(host)
      }
    }
    for (const host of root.querySelectorAll<HTMLElement>("[data-stage]")) {
      if (!stages.has(host)) attach(host)
    }
  }

  const observer = new MutationObserver((records) => {
    scan()
    const changed = new Set<HTMLElement>()
    for (const record of records) {
      if (record.type === "attributes" && record.target instanceof HTMLElement) changed.add(record.target)
    }
    for (const host of changed) {
      const input = readInput(host)
      if (input !== null) stages.get(host)?.update(input)
    }
  })
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ATTRIBUTES
  })

  const restyle = (): void => {
    for (const stage of stages.values()) stage?.restyle()
  }
  const themeObserver = new MutationObserver(restyle)
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
  const scheme = window.matchMedia("(prefers-color-scheme: dark)")
  scheme.addEventListener("change", restyle)

  scan()

  return () => {
    stopped = true
    observer.disconnect()
    themeObserver.disconnect()
    scheme.removeEventListener("change", restyle)
    for (const stage of stages.values()) stage?.dispose()
    stages.clear()
  }
}
