import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer, Scope } from "effect"
import { browserPlatform, settleAddress } from "./platform.ts"
import { installStore } from "./runtime.ts"
import { watchStages } from "./stage/host.ts"
import { SYNC } from "./state/types.ts"
import { ArcadeStore } from "./state/store.ts"
import { Arcade } from "./ui/Arcade.vibe"
import { connect } from "./wire.ts"

settleAddress()
window.addEventListener("hashchange", settleAddress)
const root = document.getElementById("root")!
const commands = import("./commands/palette.ts").then(({mountCommands})=>mountCommands())
void commands.catch(() => { /* The arcade remains usable if the palette chunk failed to load. */ })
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
    const { loadPractice, currentPractice } = await import("./authoredPractice.ts")
    const { Authored, AuthoredMessage } = await import("./ui/Authored.vibe")
    await loadPractice(game)
    root.replaceChildren()
    // Draws the board the game's module projects. The renderer loads only when a scene exists.
    watchStages(root)
    const mounted=await Effect.runPromise(Scope.provide(Scope.makeUnsafe())(BrowserHost.mountEffect(Authored,{},root)))
    window.addEventListener("arcade:authored-updated",()=>mounted.send(AuthoredMessage.Accepted({game:currentPractice().view()})))
  } else if (launchedGameSurface) {
    const store = new ArcadeStore(await connect(), browserPlatform)
    installStore(store)
    root.replaceChildren()
    watchStages(root)
    const [, practice, computer] = location.hash.match(/^#\/games\/(lines|takeaway|volley)(\/computer)?$/) ?? []
    const guest = () => location.hash.match(/^#\/games\/(t|r)\/([A-Za-z0-9_-]+)$/)
    const openGuest = (route: RegExpMatchArray | null) => {
      if (route) store.dispatch({ ...SYNC, kind: route[1] === "t" ? "visit-guest" : "open-record", lobbyId: route[2]! })
    }
    const opening = store.start(guest() === null)
    openGuest(guest())
    const section=location.hash.match(/^#\/games\/(create|play)$/)?.[1]
    if (section==="create" || section==="play") store.dispatch({...SYNC,kind:"navigate",route:section})
    window.addEventListener("hashchange",()=>{
      const next=location.hash.match(/^#\/games\/(create|play)$/)?.[1]
      if(next==="create"||next==="play") store.dispatch({...SYNC,kind:"navigate",route:next})
      openGuest(guest())
    })
    if (practice === "lines" || practice === "takeaway" || practice === "volley") {
      history.replaceState(history.state,"","#/games")
      const current=store.snapshot().table
      if (current?.game !== practice || current.mode !== "practice" || (current.computer !== null) !== !!computer) {
        void store.turn({...SYNC,kind:computer ? "play-computer" : "start-practice",game:practice},-1)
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
