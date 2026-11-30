/**
 * The wallet home: first-run choice, personal wallet, quick actions and the app library.
 *
 * `mountHome(host)` serves every route except `#/games` and `?game=`:
 *
 *   #/                  wallet home, or the first-run page until it is dismissed
 *   #/welcome           the first-run page, on request
 *   #/apps/<id>         one utility, drawn by `mountUtility`
 *   #/explorer[/query]  the explorer, drawn by `mountExplorer`
 *
 * The returned function removes everything `mountHome` added.
 */
import { BrowserHost } from "@effect/ui/html"
import { Effect, Fiber, Layer } from "effect"
import "./home.css"
import { Home } from "./Home.vibe"
import { HomeStore, installHome } from "./store.ts"

export async function mountHome(host: HTMLElement): Promise<() => void> {
  const frame = document.createElement("div")
  frame.className = "hm"
  const ui = document.createElement("div")
  ui.className = "hm-ui"
  // One host for whichever utility or explorer is open. The component never renders into it.
  const outlet = document.createElement("main")
  outlet.className = "hm-outlet"
  outlet.id = "hm-outlet"
  outlet.hidden = true
  frame.append(ui, outlet)

  const store = new HomeStore(outlet, ui)
  installHome(store)
  host.replaceChildren(frame)
  const fiber = Effect.runFork(Layer.launch(BrowserHost.mount(Home, {}, ui)))
  store.start()

  let mounted = true
  return () => {
    if (!mounted) return
    mounted = false
    store.dispose()
    Effect.runFork(Fiber.interrupt(fiber))
    installHome(null)
    frame.remove()
  }
}
