// The Base utilities: twenty mini-apps the shell lists and mounts.
//
//   import { utilities, mountUtility } from "./utilities/index.ts"
//   const unmount = mountUtility(element, "send")
//
// A form may be prefilled from the query of the hash route, for example
// `#/utilities/send?asset=usdc&to=0x…&amount=5`. See docs/utilities.md for what each
// utility reads first-hand from Base and what it takes from a provider.
import { nativeArcade } from "../home/native.ts"
import { BrowserHost } from "@effect/ui/html"
import { Effect, Fiber, Layer } from "effect"
import {
  discoverWallets, connectWallet, sendWalletTransaction, subscribeWallet, walletSnapshot
} from "../wallet/browser.ts"
import { utilities, utilityById, type UtilityInfo } from "./catalog.ts"
import { BASE_PUBLIC_RPC } from "./registry.ts"
import { installSession, makeSession, type Session } from "./session.ts"
import { utilityComponent } from "./Utility.vibe"
import "./utilities.css"

export { utilities }
export type { UtilityInfo }

let started: Session | null = null
export function utilitySession(): Session {
  if (started !== null) return started
  started = makeSession({
    rpc: import.meta.env.VITE_BASE_RPC || BASE_PUBLIC_RPC,
    wallet: {
      snapshot: walletSnapshot,
      connect: id => connectWallet(id),
      subscribe: listener => subscribeWallet(() => listener()),
      send: (call, account) => sendWalletTransaction({ to: call.to, value: call.value, data: call.data }, account)
    },
    hash: () => location.hash,
    page: () => nativeArcade ? "https://games.tevm.sh/" : location.origin + location.pathname
  })
  installSession(started)
  return started
}

const components = new Map<string, ReturnType<typeof utilityComponent>>()

/**
 * Mount utility `id` into `host` and return its unmount function. Mounting reads nothing
 * from the network and never opens the wallet: both wait for a press.
 */
export function mountUtility(host: HTMLElement, id: string): () => void {
  if (utilityById(id) === null) {
    host.textContent = "This utility does not exist."
    return () => { host.replaceChildren() }
  }
  discoverWallets()
  utilitySession()
  let component = components.get(id)
  if (component === undefined) {
    component = utilityComponent(id)
    components.set(id, component)
  }
  const surface = document.createElement("div")
  host.replaceChildren(surface)
  surface.addEventListener("click", async event => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-copy-value]") : null
    if (!button?.dataset.copyValue) return
    try {
      await navigator.clipboard.writeText(button.dataset.copyValue)
      button.textContent = "Copied"
    } catch {
      button.textContent = "Select and copy the value"
    }
  })
  const fiber = Effect.runFork(Layer.launch(BrowserHost.mount(component, {}, surface)))
  let mounted = true
  return () => {
    if (!mounted) return
    mounted = false
    Effect.runFork(Fiber.interrupt(fiber))
    surface.remove()
  }
}
