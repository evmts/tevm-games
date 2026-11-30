import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { browserPlatform } from "./platform.ts"
import { installStore } from "./runtime.ts"
import { watchStages } from "./stage/host.ts"
import { ArcadeStore } from "./state/store.ts"
import { Arcade } from "./ui/Arcade.vibe"
import { connect } from "./wire.ts"

const root = document.getElementById("root")!
const game = new URL(location.href).searchParams.get("game")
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
  } else {
    const store = new ArcadeStore(await connect(), browserPlatform)
    installStore(store)
    root.replaceChildren()
    watchStages(root)
    Effect.runFork(Layer.launch(BrowserHost.mount(Arcade, {}, root)))
    void store.start()
  }
} catch {
  root.textContent = game
    ? "This game could not open. Open it once while the local client is running, then it works offline."
    : "Arcade could not start. Reload to try again."
}
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js").catch(() => {})
}
