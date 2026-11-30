import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { browserPlatform } from "./platform.ts"
import { installStore } from "./runtime.ts"
import { watchStages } from "./stage/host.ts"
import { SYNC } from "./state/types.ts"
import { ArcadeStore } from "./state/store.ts"
import { Arcade } from "./ui/Arcade.vibe"
import { connect } from "./wire.ts"

const root = document.getElementById("root")!
const game = new URL(location.href).searchParams.get("game")
const gameSurface = () => !!game || location.hash === "#/games" || location.hash.startsWith("#/games/")
const launchedGameSurface = gameSurface()
window.addEventListener("hashchange", () => {
  if (launchedGameSurface !== gameSurface()) location.reload()
})
try {
  if (game) {
    // An authored game needs only its cached module and the bundled interpreter, so it opens offline.
    const theme = browserPlatform.readStorage("arcade.theme")
    if (theme === "dark" || theme === "light") browserPlatform.applyTheme(theme)
    const { loadPractice } = await import("./authoredPractice.ts")
    const { Authored } = await import("./ui/Authored.vibe")
    await loadPractice(game)
    root.replaceChildren()
    // Draws the board the game's module projects. The renderer loads only when a scene exists.
    watchStages(root)
    Effect.runFork(Layer.launch(BrowserHost.mount(Authored, {}, root)))
  } else if (launchedGameSurface) {
    const store = new ArcadeStore(await connect(), browserPlatform)
    installStore(store)
    root.replaceChildren()
    watchStages(root)
    const practice = location.hash.match(/^#\/games\/(lines|takeaway)$/)?.[1]
    const opening = store.start()
    if (practice === "lines" || practice === "takeaway") {
      history.replaceState(history.state,"","#/games")
      const current=store.snapshot().table
      if (current?.game !== practice || current.mode !== "practice") {
        void store.turn({...SYNC,kind:"start-practice",game:practice},-1)
      }
    }
    Effect.runFork(Layer.launch(BrowserHost.mount(Arcade, {}, root)))
    void opening
  } else {
    const { mountHome } = await import("./home/index.ts")
    root.replaceChildren()
    await mountHome(root)
  }
} catch {
  root.textContent = game
    ? "This game could not open. Open it once while the local client is running, then it works offline."
    : "Arcade could not start. Reload to try again."
}
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js").catch(() => {})
}
