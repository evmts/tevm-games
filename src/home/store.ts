import { nativeArcade, utilityUrl } from "./native.ts"
/**
 * State of the wallet home: route, first-run choice, wallet, native release and app library.
 *
 * The Effect UI component in `Home.vibe` holds no state of its own beyond the library search
 * field. It sends an Intent, `turn` applies it, and the next view comes back. That is the same
 * contract as `ArcadeStore`, so both halves of the app read alike.
 *
 * Three modules arrive by dynamic import, so the first-run page loads none of them:
 *   ../wallet/browser.ts   after the first-run page is left. Nothing here prompts a wallet;
 *                          `connectWallet` runs only from a press.
 *   ../utilities/index.ts  for the library list and for `#/apps/<id>`.
 *   ../explorer/index.ts   for `#/explorer[/query]`.
 *
 * Utilities and the explorer draw into one outlet element that this store owns. The component
 * never renders into it, so the UI's DOM diff and a mounted app cannot disturb each other.
 */
import { GAME_COPY, GAME_KINDS } from "../games.ts"
import { browserPlatform } from "../platform.ts"

type WalletModule = typeof import("../wallet/browser.ts")

export type HomeRoute = "welcome" | "home" | "explorer" | "app" | "away"
export type Theme = "system" | "light" | "dark"
export type Load = "idle" | "loading" | "ready" | "failed"

export interface LibraryItem {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly description: string
  readonly href: string
}

export interface ReleaseView {
  /**
   * checking   no answer yet; the link is not active
   * available  this origin confirmed the archive exists
   * external   a build-time URL on another origin; it cannot be probed, so the page says where it leads
   * missing    this origin answered that the archive is not published
   * unknown    the check could not run (offline, server error); the link stays and the page says so
   */
  readonly phase: "checking" | "available" | "external" | "missing" | "unknown"
  readonly url: string
  /** Version and size when the release endpoint reports them. Never invented. */
  readonly detail: string
}

export interface WalletView {
  /** `idle` until the first-run page is left. `failed` when the wallet module did not load. */
  readonly phase: Load
  readonly address: string
  readonly chain: string
  readonly onBase: boolean
  /** Formatted ETH without a ticker, or "" when no balance has been read. */
  readonly usdc: string
  readonly balance: string
  readonly error: string
  readonly pending: boolean
  readonly action: "" | "discover" | "connect" | "disconnect" | "refresh"
  readonly providers: ReadonlyArray<{ readonly id: string; readonly name: string }>
}

export interface OutletView {
  readonly phase: Load
  readonly title: string
  readonly category: string
  readonly error: string
}

export interface HomeView {
  readonly rev: number
  readonly route: HomeRoute
  readonly online: boolean
  readonly theme: Theme
  readonly copied: boolean
  readonly release: ReleaseView
  readonly wallet: WalletView
  readonly library: { readonly phase: Load; readonly items: ReadonlyArray<LibraryItem> }
  readonly outlet: OutletView
}

export interface Intent {
  readonly kind:
    | "sync"
    | "continue-web"
    | "cycle-theme"
    | "skip-to-content"
    | "check-release"
    | "discover"
    | "connect"
    | "disconnect"
    | "refresh"
    | "copy-address"
    | "load-library"
    | "retry-outlet"
  /** The provider id for `connect`. Empty lets the wallet module choose. */
  readonly id: string
}

export const SYNC: Intent = { kind: "sync", id: "" }

export const ONBOARDED_KEY = "arcade.onboarded"
const THEME_KEY = "arcade.theme"
const RELEASE_API = "/api/native-release"
const DEFAULT_DOWNLOAD = "/downloads/Tevm-Arcade-macOS-arm64.zip"

const BASE_CHAINS: Readonly<Record<number, string>> = { 8453: "Base", 84532: "Base Sepolia" }

/** While one of these actions runs, the store starts no other wallet action. */
export const walletBusy = (action: WalletView["action"]): boolean => action !== "" && action !== "discover"

const reasonOf = (cause: unknown, fallback: string): string =>
  cause instanceof Error && cause.message !== "" ? cause.message : typeof cause === "string" && cause !== "" ? cause : fallback

/** `0x2105` and `8453` both name Base. */
export const chainNumber = (chainId: string | null): number | null => {
  if (chainId === null || chainId === "") return null
  const value = /^0x[0-9a-fA-F]+$/.test(chainId) ? Number.parseInt(chainId, 16) : /^\d+$/.test(chainId) ? Number(chainId) : NaN
  return Number.isSafeInteger(value) ? value : null
}

const megabytes = (bytes: unknown): string =>
  typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB` : ""

interface Parsed {
  readonly route: HomeRoute
  /** Utility id for `app`, search text for `explorer`. */
  readonly arg: string
}

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

export const parseHash = (hash: string, onboarded: boolean): Parsed => {
  const path = hash.replace(/^#\/?/, "").replace(/\/+$/, "")
  if (path === "welcome") return { route: "welcome", arg: "" }
  if (path === "games" || path.startsWith("games/")) return { route: "away", arg: "" }
  if (path === "explorer" || path.startsWith("explorer?")) return { route: "explorer", arg: path.slice("explorer".length) }
  if (path.startsWith("explorer/")) return { route: "explorer", arg: decode(path.slice("explorer/".length)) }
  if (path.startsWith("apps/") && path.length > "apps/".length) return { route: "app", arg: decode(path.slice("apps/".length).split("?")[0]) }
  return { route: onboarded ? "home" : "welcome", arg: "" }
}

interface Waiter {
  readonly afterRev: number
  readonly resolve: (view: HomeView | null) => void
}

export class HomeStore {
  private rev = 0
  private cached: HomeView | null = null
  private waiter: Waiter | null = null
  private disposed = false
  private readonly cleanups: Array<() => void> = []

  private parsed: Parsed
  private onboarded: boolean
  private theme: Theme
  private online = navigator.onLine
  private copied = false
  private copyTimer = 0

  private release: ReleaseView
  private releaseRun = 0

  private walletModule: WalletModule | null = null
  private walletLoad: Promise<void> | null = null
  private walletPhase: Load = "idle"
  private walletAction: WalletView["action"] = ""
  /** A failure this page saw itself: a rejected call, or the module failing to load. */
  private walletFault = ""
  private discovered = false

  private libraryPhase: Load = "idle"
  private items: ReadonlyArray<LibraryItem> = []

  private outlet: OutletView = { phase: "idle", title: "", category: "", error: "" }
  private outletRun = 0
  private outletDispose: (() => void) | null = null
  /** What the outlet currently shows: `explorer` or `app:<id>`. */
  private outletKey = ""

  constructor(
    /** The element utilities and the explorer mount into. */
    private readonly outletHost: HTMLElement,
    /** The element the component renders into, for focus moves. */
    private readonly uiHost: HTMLElement
  ) {
    const saved = browserPlatform.readStorage(THEME_KEY)
    this.theme = saved === "light" || saved === "dark" ? saved : "system"
    this.onboarded = nativeArcade || browserPlatform.readStorage(ONBOARDED_KEY) !== null
    this.parsed = parseHash(location.hash, this.onboarded)
    const configured = import.meta.env["VITE_NATIVE_RELEASE_URL"]
    this.release = {
      phase: "checking",
      url: typeof configured === "string" && configured !== "" ? configured : DEFAULT_DOWNLOAD,
      detail: ""
    }
  }

  start(): void {
    browserPlatform.applyTheme(this.theme)
    this.listen(window, "hashchange", () => this.routeChanged())
    this.listen(window, "online", () => this.connectivity())
    this.listen(window, "offline", () => this.connectivity())
    this.listen(document, "keydown", (event) => this.shortcut(event as KeyboardEvent))
    this.enter(false)
  }

  dispose(): void {
    this.disposed = true
    for (const cleanup of this.cleanups.splice(0)) cleanup()
    window.clearTimeout(this.copyTimer)
    this.clearOutlet()
    const waiter = this.waiter
    this.waiter = null
    waiter?.resolve(null)
  }

  snapshot(): HomeView {
    if (this.cached === null) this.cached = this.build()
    return this.cached
  }

  /**
   * Apply `intent`, then resolve with the next view newer than `afterRev`. One caller waits at a
   * time: a new call, an aborted `signal` or `dispose` resolves the earlier one with `null`.
   */
  turn(intent: Intent, afterRev: number, signal?: AbortSignal): Promise<HomeView | null> {
    const previous = this.waiter
    this.waiter = null
    previous?.resolve(null)
    if (this.disposed) return Promise.resolve(null)
    const before = this.rev
    this.applyIntent(intent)
    // Every press gets an answer, even one that changed nothing.
    if (intent.kind !== "sync" && this.rev === before) this.bump()
    if (this.rev > afterRev) return Promise.resolve(this.snapshot())
    return new Promise((resolve) => {
      const onAbort = (): void => {
        if (this.waiter === waiter) this.waiter = null
        resolve(null)
      }
      const waiter: Waiter = {
        afterRev,
        resolve: (view) => {
          signal?.removeEventListener("abort", onAbort)
          resolve(view)
        }
      }
      if (signal?.aborted) return resolve(null)
      signal?.addEventListener("abort", onAbort, { once: true })
      this.waiter = waiter
    })
  }

  // ---- Intents ------------------------------------------------------------

  applyIntent(intent: Intent): void {
    switch (intent.kind) {
      case "sync":
        return
      case "continue-web":
        this.onboarded = true
        browserPlatform.writeStorage(ONBOARDED_KEY, "web")
        if (/^#\/?welcome\/?$/.test(location.hash)) {
          // Leaves the first-run page in history, so Back returns to it.
          location.hash = "#/"
          return
        }
        this.routeChanged()
        return
      case "cycle-theme":
        this.theme = this.theme === "system" ? "light" : this.theme === "light" ? "dark" : "system"
        browserPlatform.writeStorage(THEME_KEY, this.theme === "system" ? null : this.theme)
        browserPlatform.applyTheme(this.theme)
        this.bump()
        return
      case "skip-to-content":
        this.focusHeading()
        return
      case "check-release":
        void this.checkRelease()
        return
      case "discover":
        this.discovered = false
        void this.discover()
        return
      case "connect":
        void this.walletCall("connect", (wallet) => wallet.connectWallet(intent.id === "" ? undefined : intent.id))
        return
      case "disconnect":
        void this.walletCall("disconnect", (wallet) => wallet.disconnectWallet())
        return
      case "refresh":
        void this.walletCall("refresh", (wallet) => wallet.refreshWallet())
        return
      case "copy-address":
        void this.copyAddress()
        return
      case "load-library":
        this.libraryPhase = "idle"
        void this.loadLibrary()
        return
      case "retry-outlet":
        this.outletKey = ""
        this.showOutlet()
        return
    }
  }

  // ---- Routes -------------------------------------------------------------

  private routeChanged(): void {
    const before = this.parsed
    this.parsed = parseHash(location.hash, this.onboarded)
    this.enter(before.route !== this.parsed.route || before.arg !== this.parsed.arg)
  }

  /** Starts whatever the current route needs. `moved` moves focus to the new page's heading. */
  private enter(moved: boolean): void {
    const route = this.parsed.route
    if (route === "welcome") {
      if (this.release.phase === "checking") void this.checkRelease()
    } else if (route !== "away") {
      void this.loadWallet()
      if (route === "home") {
        void this.discover()
        void this.loadLibrary()
      }
    }
    this.showOutlet()
    this.bump()
    if (moved) this.focusHeading()
  }

  private focusHeading(): void {
    // The view arrives a few frames after the store changes, so look for it briefly.
    let tries = 40
    const look = (): void => {
      if (this.disposed) return
      const target = this.uiHost.querySelector<HTMLElement>(`[data-heading="${this.parsed.route}"]`)
      if (target !== null) {
        target.focus({ preventScroll: true })
        window.scrollTo({ top: 0 })
        return
      }
      tries -= 1
      if (tries > 0) requestAnimationFrame(look)
    }
    requestAnimationFrame(look)
  }

  private shortcut(event: KeyboardEvent): void {
    if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || this.parsed.route !== "home") return
    const active = document.activeElement
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) return
    if (active instanceof HTMLElement && active.isContentEditable) return
    const field = this.uiHost.querySelector<HTMLInputElement>("#hm-search")
    if (field === null) return
    event.preventDefault()
    field.focus()
    field.select()
  }

  private connectivity(): void {
    this.online = navigator.onLine
    this.bump()
    if (!this.online) return
    // Back online: redo what failed for lack of a connection.
    if (this.release.phase === "unknown") void this.checkRelease()
    if (this.libraryPhase === "failed" && this.parsed.route === "home") {
      this.libraryPhase = "idle"
      void this.loadLibrary()
    }
  }

  // ---- Native release -------------------------------------------------------

  /**
   * Packaging a Mac build and publishing it are separate events. `/api/native-release` answers
   * `{ available, url?, version?, bytes? }`. Without that endpoint the page asks this origin for
   * the archive's headers. A URL on another origin cannot be asked, so the page links to it and
   * says where it leads.
   */
  private async checkRelease(): Promise<void> {
    const run = ++this.releaseRun
    const settle = (next: Partial<ReleaseView>): void => {
      if (run !== this.releaseRun || this.disposed) return
      this.release = { ...this.release, ...next }
      this.bump()
    }
    settle({ phase: "checking" })
    const target = new URL(this.release.url, location.href)
    try {
      const answer = await fetch(RELEASE_API, { headers: { accept: "application/json" }, cache: "no-store" })
      if (answer.ok && (answer.headers.get("content-type") ?? "").includes("json")) {
        const body = await answer.json() as { available?: unknown; url?: unknown; version?: unknown; bytes?: unknown; notarized?: unknown }
        // Only a web address may replace the default link.
        const offered = body.url === DEFAULT_DOWNLOAD ? DEFAULT_DOWNLOAD : ""
        const url = offered !== "" ? offered : this.release.url
        const version = typeof body.version === "string" && body.version !== "" ? `Version ${body.version}` : ""
        const detail = ["Apple silicon · macOS 26.2+", version, megabytes(body.bytes), body.notarized === true ? "Apple notarized" : "Developer ID signed · Apple notarization pending"].filter((part) => part !== "").join(" · ")
        return settle(body.available === true ? { phase: "available", url, detail } : { phase: "missing", detail: "" })
      }
      if (target.origin !== location.origin) return settle({ phase: "external", detail: target.hostname })
      const head = await fetch(target.href, { method: "HEAD", cache: "no-store" })
      // A single-page fallback answers 200 with HTML for a file that does not exist.
      const html = (head.headers.get("content-type") ?? "").includes("text/html")
      if (head.ok && !html) return settle({ phase: "available", detail: megabytes(Number(head.headers.get("content-length"))) })
      return settle({ phase: head.status === 404 || html ? "missing" : "unknown" })
    } catch {
      settle(target.origin === location.origin ? { phase: "unknown", detail: "" } : { phase: "external", detail: target.hostname })
    }
  }

  // ---- Wallet ---------------------------------------------------------------

  /** One load at a time: callers that arrive while it runs wait for the same result. */
  private loadWallet(): Promise<void> {
    if (this.walletPhase === "ready") return Promise.resolve()
    this.walletLoad ??= this.importWallet().finally(() => {
      this.walletLoad = null
    })
    return this.walletLoad
  }

  private async importWallet(): Promise<void> {
    this.walletPhase = "loading"
    this.walletFault = ""
    this.bump()
    try {
      const wallet = await import("../wallet/browser.ts")
      if (this.disposed) return
      this.walletModule = wallet
      const stop: unknown = wallet.subscribeWallet(() => this.bump())
      if (typeof stop === "function") this.cleanups.push(stop as () => void)
      this.walletPhase = "ready"
    } catch (cause) {
      this.walletPhase = "failed"
      this.walletFault = reasonOf(cause, "The wallet could not load.")
    }
    this.bump()
  }

  /** Asks installed wallets to announce themselves. This never opens a wallet prompt. */
  private async discover(): Promise<void> {
    if (this.discovered) return
    this.discovered = true
    await this.walletCall("discover", (wallet) => wallet.discoverWallets())
    // The module did not load, so no wallet was asked. Let the next visit try again.
    if (this.walletModule === null) this.discovered = false
  }

  private async walletCall(action: WalletView["action"], run: (wallet: WalletModule) => unknown): Promise<void> {
    if (this.walletPhase !== "ready") await this.loadWallet()
    const wallet = this.walletModule
    if (wallet === null || this.disposed) return
    if (walletBusy(this.walletAction)) return
    this.walletAction = action
    this.walletFault = ""
    this.bump()
    try {
      await run(wallet)
    } catch (cause) {
      this.walletFault = reasonOf(cause, "The wallet did not answer.")
    }
    if (this.walletAction === action) this.walletAction = ""
    this.bump()
  }

  private async copyAddress(): Promise<void> {
    const address = this.walletModule?.walletSnapshot().address ?? null
    if (address === null) return
    try {
      await browserPlatform.copyText(address)
      this.copied = true
      window.clearTimeout(this.copyTimer)
      this.copyTimer = window.setTimeout(() => {
        this.copied = false
        this.bump()
      }, 2400)
    } catch {
      this.walletFault = "The address could not be copied. Select it and copy it by hand."
    }
    this.bump()
  }

  // ---- Library and outlet -----------------------------------------------------

  private async loadLibrary(): Promise<void> {
    if (this.libraryPhase === "loading" || this.libraryPhase === "ready") return
    this.libraryPhase = "loading"
    this.bump()
    const games: ReadonlyArray<LibraryItem> = GAME_KINDS.map((kind) => ({
      id: `game-${kind}`,
      name: GAME_COPY[kind].name,
      category: "Games",
      description: GAME_COPY[kind].rule,
      href: "#/games/" + kind
    }))
    const explorer: LibraryItem = {
      id: "explorer",
      name: "Explorer",
      category: "Explorer",
      description: "Look up an address, transaction or block.",
      href: "#/explorer"
    }
    try {
      const { utilities } = await import("../utilities/index.ts")
      this.items = [
        ...utilities.filter(utility=>utility.id !== "explorer").map((utility) => ({
          id: utility.id,
          name: utility.name,
          category: utility.category,
          description: utility.description,
          href: utilityUrl(utility.id)
        })),
        explorer,
        ...games
      ]
      this.libraryPhase = "ready"
    } catch {
      // The games and the explorer are still reachable, so list them.
      this.items = [explorer, ...games]
      this.libraryPhase = "failed"
    }
    this.bump()
  }

  private clearOutlet(): void {
    this.outletRun += 1
    const dispose = this.outletDispose
    this.outletDispose = null
    this.outletKey = ""
    try {
      dispose?.()
    } catch {
      // A failed teardown must not block the next page.
    }
    this.outletHost.replaceChildren()
  }

  private showOutlet(): void {
    const { route, arg } = this.parsed
    if (route !== "explorer" && route !== "app") {
      this.clearOutlet()
      this.outletHost.hidden = true
      this.outlet = { phase: "idle", title: "", category: "", error: "" }
      return
    }
    const key = route === "explorer" ? "explorer" : location.hash
    // The explorer owns `#/explorer/…` while it is open: a search inside it must not remount it.
    if (key === this.outletKey) return
    this.clearOutlet()
    this.outletKey = key
    this.outletHost.hidden = false
    const run = this.outletRun
    const title = route === "explorer" ? "Explorer" : this.items.find((item) => item.id === arg)?.name ?? ""
    this.outlet = { phase: "loading", title, category: "", error: "" }
    const settle = (next: Partial<OutletView>): void => {
      if (run !== this.outletRun || this.disposed) return
      this.outlet = { ...this.outlet, ...next }
      this.bump()
    }
    const mounted = (dispose: unknown): void => {
      if (run !== this.outletRun || this.disposed) {
        if (typeof dispose === "function") dispose()
        return
      }
      this.outletDispose = typeof dispose === "function" ? (dispose as () => void) : null
    }
    const failed = (fallback: string) => (cause: unknown): void => {
      if (run === this.outletRun) this.outletHost.replaceChildren()
      settle({ phase: "failed", error: this.online ? reasonOf(cause, fallback) : "You are offline and this page has not been loaded on this device yet." })
    }
    if (route === "explorer") {
      void import("../explorer/index.ts").then(({ mountExplorer }) => {
        if (run !== this.outletRun || this.disposed) return
        mounted(mountExplorer(this.outletHost, arg, { replay: async (hash,signal) => (await import("../wallet/replay.ts")).replayBaseTransaction(hash,signal) }))
        settle({ phase: "ready" })
      }).catch(failed("The explorer could not open."))
      return
    }
    void import("../utilities/index.ts").then(({ utilities, mountUtility }) => {
      if (run !== this.outletRun || this.disposed) return
      const utility = utilities.find((entry) => entry.id === arg)
      if (utility === undefined) {
        return settle({ phase: "failed", title: "App not found", error: `No app is named “${arg}”. Pick one from the library.` })
      }
      settle({ title: utility.name, category: utility.category })
      mounted(mountUtility(this.outletHost, utility.id))
      settle({ phase: "ready" })
    }).catch(failed("This app could not open."))
  }

  // ---- View -----------------------------------------------------------------

  private listen(target: EventTarget, type: string, handler: (event: Event) => void): void {
    target.addEventListener(type, handler)
    this.cleanups.push(() => target.removeEventListener(type, handler))
  }

  private bump(): void {
    if (this.disposed) return
    this.rev += 1
    this.cached = null
    const waiter = this.waiter
    if (waiter !== null && this.rev > waiter.afterRev) {
      this.waiter = null
      waiter.resolve(this.snapshot())
    }
  }

  private wallet(): WalletView {
    const live = this.walletModule?.walletSnapshot() ?? null
    const chain = chainNumber(live?.chainId ?? null)
    return {
      phase: this.walletPhase,
      address: live?.address ?? "",
      chain: chain === null ? "" : BASE_CHAINS[chain] ?? `Chain ${chain}`,
      onBase: chain === 8453,
      balance: live?.balance ?? "",
      usdc: live?.usdc ?? "",
      error: live?.error ?? this.walletFault,
      pending: live?.pending ?? false,
      action: this.walletAction,
      providers: (live?.providers ?? []).map(({ id, name }) => ({ id, name }))
    }
  }

  private build(): HomeView {
    return {
      rev: this.rev,
      route: this.parsed.route,
      online: this.online,
      theme: this.theme,
      copied: this.copied,
      release: this.release,
      wallet: this.wallet(),
      library: { phase: this.libraryPhase, items: this.items },
      outlet: this.outlet
    }
  }
}

let installed: HomeStore | null = null

export const installHome = (store: HomeStore | null): void => {
  installed = store
}

export const home = (): HomeStore => {
  if (installed === null) throw new Error("HomeStore is not installed. Call mountHome first.")
  return installed
}
