import { gameWallet } from "./wallet/browser.ts"
// The browser side of live tables for an authored game: fetch, storage, the EIP-1193 wallet
// and the Effect runtimes. Every rule lives in authoredNetwork.vibe and network/agent.vibe.
import { Effect, Layer, ManagedRuntime } from "effect"
import type { Address, Hex } from "@tevm/effect"
import { CustomTransport, type Eip1193Provider } from "voltaire-effect/transport"
import { describe, parseConfig, type NetworkConfig } from "../network/config.vibe"
import { chainLayer } from "../network/lobby.vibe"
import { publicGames } from "../network/catalog.vibe"
import { fetchRelay } from "../network/platform.ts"
import { storedOutbox } from "../network/outbox.ts"
import {
  liveTables, walletAccount, offlineTable, previewMove, type SavedTranscript, type Charge, type ChargeRequest, type TableRow, type TableView
} from "./authoredNetwork.vibe"
import { browserChainPlatform, ruleRuntime } from "./engine.ts"

export interface LiveOverview {
  /** The connected account, or "". */
  readonly account: string
  readonly publication: string
  readonly tables: ReadonlyArray<TableRow>
  /** Hash of a charge this device submitted that Base has not confirmed, or "". */
  readonly pending: string
  /** The table this device had open, or "". */
  readonly matchId: string
}

/** What the fee confirmation shows. `to` is the lobby the fee is paid to. */
export interface ChargeView {
  readonly kind: string
  readonly subject: string
  readonly fee: string
  readonly wei: string
  readonly to: string
}

/** The board after a move the player has not signed yet. */
export interface Preview { readonly matchId: string; readonly turn: number; readonly scene: string }

interface Saved { matchId?: string; pending?: string }

const GAME = /^0x[0-9a-f]{64}$/
const TABLE_KEY = "arcade.authored.live.v1."
// Set once the player has connected a wallet here. Only then is the wallet asked, silently, on reload.
const WALLET_KEY = "arcade.authored.wallet"

function stored(key: string) { try { return localStorage.getItem(key) } catch { return null } }
function store(key: string, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value) } catch { /* Play continues without storage. */ }
}
/** Rejections become plain errors whose message is safe to show. */
function guard<A>(work: Promise<A>): Promise<A> {
  return work.catch(cause => { throw new Error(describe(cause).message) })
}

function liveBridgeFor(game: string) {
  const platform = browserChainPlatform
  const storage = storedOutbox({ get: stored, set: store })
  /** Counts signatures saved by this page. */
  let signatures = 0
  const outbox: typeof storage = { ...storage, save(id, event) { signatures += 1; storage.save(id, event) } }
  const signerRuntime = (config: NetworkConfig, wallet: Eip1193Provider) =>
    ManagedRuntime.make(Layer.mergeAll(chainLayer(config, platform), CustomTransport(wallet)))
  const start = async () => {
    const response = await fetch("/api/network")
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
      throw new Error("Base tables are offline.")
    }
    const config = await Effect.runPromise(parseConfig(await response.json()))
    return {
      config,
      catalog: publicGames(config),
      api: liveTables(config, fetchRelay(import.meta.env.VITE_RELAY_URL || "/api"), outbox),
      reads: ManagedRuntime.make(chainLayer(config, platform))
    }
  }
  let ready: ReturnType<typeof start> | undefined
  const service = () => ready ??= start().catch(cause => { ready = undefined; throw cause })

  let signer: { runtime: ReturnType<typeof signerRuntime>; account: Address } | undefined
  let publication = ""
  let shown: { request: ChargeRequest; charge: Charge } | undefined
  let requestedMatch = new URL(location.href).searchParams.get("match") || ""
  let watching = ""
  let last: TableView | undefined
  /** The signed history behind `last`, for drawing a move before it is signed. */
  let signedHistory: SavedTranscript | undefined
  /** Why a move at a table was not used. Shown until the player's next move there. */
  const losses = new Map<string, string>()
  /** Counts moves that ended. A reading that began before one did is older than what the page shows. */
  let moved = 0
  /** Ends when the wallet has answered the last move it was shown and the move was sent. */
  let asking: Promise<unknown> = Promise.resolve()
  /** Stops waiting for the wallet that holds the last move. */
  let stopAsking = () => {}

  const key = TABLE_KEY + game
  const saved = (): Saved => {
    try {
      const value = JSON.parse(stored(key) || "{}") as Saved | null
      return {
        matchId: typeof value?.matchId === "string" ? value.matchId : "",
        pending: typeof value?.pending === "string" ? value.pending : ""
      }
    } catch { return {} }
  }
  const save = (patch: Saved) => {
    const next = { ...saved(), ...patch }
    store(key, next.matchId || next.pending ? JSON.stringify(next) : null)
  }

  async function connect(interactive: boolean) {
    const { config } = await service()
    const wallet = await gameWallet(interactive)
    if (!wallet) {
      if (interactive) throw new Error("No Base wallet was found in this browser.")
      return
    }
    const runtime = signerRuntime(config, wallet)
    const account = await guard(runtime.runPromise(walletAccount(false))).catch(async cause => {
      await runtime.dispose()
      throw cause
    })
    const previous = signer
    signer = account === null ? undefined : { runtime, account }
    if (account === null) await runtime.dispose()
    else store(WALLET_KEY, "1")
    // Leaving or refreshing connects again. A move the wallet still shows needs the runtime that asked for it.
    void asking.then(() => previous?.runtime.dispose()).catch(() => {})
    if (account === null && interactive) throw new Error("The wallet did not share an account.")
  }
  function seated() {
    if (!signer) throw new Error("Connect a Base wallet first.")
    return signer
  }

  const journalKey = (matchId: string) => "arcade.authored.journal.v1."+game+"."+matchId
  function keep(matchId:string, verified:{view:TableView;transcript:SavedTranscript|null}): TableView {
    if (verified.transcript) {
      if (watching === matchId) signedHistory = verified.transcript
      store(journalKey(matchId),JSON.stringify(verified.transcript))
    }
    return verified.view
  }
  function told(view: TableView): TableView {
    if (view.lost) losses.set(view.matchId, view.lost)
    return { ...view, lost: losses.get(view.matchId) ?? "" }
  }
  function savedCount(matchId: string): number {
    try {
      const count = (JSON.parse(stored(journalKey(matchId)) ?? "null") as SavedTranscript | null)?.count
      return typeof count === "number" ? count : 0
    } catch { return 0 }
  }
  /** Keep a reading, unless the hub returned fewer moves than this device has verified. */
  async function settle(matchId: string, verified: { view: TableView; transcript: SavedTranscript | null }): Promise<TableView> {
    if (verified.transcript && savedCount(matchId) > verified.transcript.count) {
      // A damaged copy does not outrank the hub.
      const longer = await replaySaved(matchId, new Error("behind")).catch(() => null)
      if (longer) return { ...longer, seat: verified.view.seat, lost: verified.view.lost,
        note: "The game hub is missing moves that this device has saved. You can play when it has caught up." }
    }
    return keep(matchId, verified)
  }
  async function replaySaved(matchId:string, cause: unknown): Promise<TableView> {
    const raw = stored(journalKey(matchId))
    if (!raw) throw cause
    try {
      return await ruleRuntime.runPromise(offlineTable(game,matchId,JSON.parse(raw) as SavedTranscript,outbox.read(matchId)))
    } catch { throw new Error("Saved signed moves failed verification.") }
  }

  const bridge = {
    game,
    /** `action` is "refresh", "connect" (the only one that opens the wallet) or "leave". */
    async overview(action: string): Promise<LiveOverview> {
      if (action === "leave") {
        requestedMatch = ""
        const url = new URL(location.href)
        if (url.searchParams.has("match")) {
          url.searchParams.delete("match")
          history.replaceState(null,"",url)
        }
        watching = ""
        last = undefined
        save({ matchId: "" })
      }
      const { api, reads, catalog } = await service()
      if (action === "connect") await connect(true)
      else if (stored(WALLET_KEY) === "1") await connect(false).catch(() => { signer = undefined })
      let pending = saved().pending ?? ""
      if (/^0x[0-9a-f]{64}$/.test(pending)) {
        const status = await reads.runPromise(api.chargeStatus(pending as Hex)).catch(() => "pending")
        if (status !== "pending") { pending = ""; save({ pending: "" }) }
      } else pending = ""
      const tables = await guard(reads.runPromise(api.discover(game, signer?.account ?? null)))
      if (!publication) {
        const published = await reads.runPromise(catalog.artifact(game as Hex)).catch(() => null)
        publication = published?.publication || ""
      }
      if (requestedMatch && tables.some(table => table.matchId === requestedMatch)) {
        save({matchId:requestedMatch})
        requestedMatch = ""
      }
      return { account: signer?.account ?? "", publication, tables, pending, matchId: saved().matchId ?? "" }
    },
    /** The exact charge for opening (`subject` is a WasmGame address) or joining (`subject` is a match ID). */
    async quote(kind: string, subject: string): Promise<ChargeView> {
      const { api, reads } = await service()
      if (saved().pending) throw new Error("Wait for the pending payment on Base, then refresh your tables.")
      const request: ChargeRequest = kind === "join" ? { kind: "join", matchId: subject } : { kind: "create", rules: subject, proof: kind === "create-zk" ? 1 : 0 }
      const charge = await guard(reads.runPromise(api.quote(game, seated().account, request)))
      shown = { request, charge }
      return { kind, subject, fee: charge.fee, wei: charge.wei, to: charge.to }
    },
    /** Pay the charge last shown. `wei` is the amount the player confirmed. */
    async pay(wei: string): Promise<string> {
      const { api } = await service()
      const { runtime, account } = seated()
      if (!navigator.onLine) throw new Error("Reconnect before paying a table fee.")
      const confirmed = shown
      if (!confirmed || confirmed.charge.wei !== wei) throw new Error("Request the fee again before paying.")
      shown = undefined
      const matchId = await guard(runtime.runPromise(api.pay(
        game, account, confirmed.request, confirmed.charge, hash => save({ pending: hash })
      )))
      save({ pending: "", matchId })
      return matchId
    },
    /** Read a table. `wait` of 0 opens it; a later poll of a table the player left is refused. */
    async table(matchId: string, wait: number): Promise<TableView> {
      if (wait === 0) {
        watching = matchId
        last = undefined
        signedHistory = undefined
        save({ matchId })
      } else await new Promise(resolve => setTimeout(resolve, wait))
      if (watching !== matchId) throw new Error("This table is no longer open on this page.")
      const began = moved
      let view: TableView
      try {
        const { api, reads } = await service()
        const verified = await guard(reads.runPromise(api.table(game, matchId, signer?.account ?? null)))
        view = await settle(matchId,verified)
        if (view.phase === "opening" && stored(journalKey(matchId))) view = await replaySaved(matchId,new Error(view.note))
      } catch (error) {
        view = await replaySaved(matchId,error)
      }
      // A move ended while this read was under way, so what the page shows is newer.
      if (began !== moved && last?.matchId === matchId) return told({ ...last, lost: view.lost })
      if (watching === matchId) last = view
      return told(view)
    },
    /** Draw `data` on the board now shown. It asks nobody, so it answers before the wallet opens. */
    async preview(matchId: string, data: string): Promise<Preview> {
      if (last?.matchId !== matchId || !signedHistory || last.turn !== signedHistory.count) throw new Error("This table has not been read yet.")
      const { turn, seat, state } = last
      return { matchId, turn, scene: await guard(ruleRuntime.runPromise(previewMove(signedHistory, state as Hex, seat, data.trim()))) }
    },
    /** Take back a move the wallet has not signed. A signature that arrives later is not used. */
    takeBack() { stopAsking() },
    /** Sign `data` with the wallet as the seated account and submit it to the hub. */
    async move(matchId: string, data: string): Promise<TableView> {
      losses.delete(matchId)
      const { api } = await service()
      const { runtime, account } = seated()
      if (!navigator.onLine || last?.phase === "offline") throw new Error("Reconnect before signing a move.")
      const waiting = new AbortController(), before = signatures
      stopAsking = () => waiting.abort()
      const playing = runtime.runPromise(
        api.play(game, matchId, account, data.trim(), watching === matchId ? signedHistory?.count : undefined), { signal: waiting.signal })
      asking = playing.catch(() => {})
      const played = await playing.catch((cause: unknown) => {
        if (waiting.signal.aborted) {
          // A move is saved as soon as it is signed. From then on only the hub decides it, and it may have done so.
          if (signatures !== before || outbox.read(matchId) !== null) return "Your move was already signed, so it cannot be taken back."
          throw new Error("You took the move back. If your wallet still shows it, decline it there.")
        }
        const { code, message } = describe(cause)
        if (code !== "undelivered") throw new Error(message)
        return message
      }).finally(() => { moved += 1 })
      const read = typeof played === "string" ? null : await settle(matchId,played)
      // Base or the hub went away after the wallet signed. Show the signed move on the saved table.
      const unread = read === null ? String(played) : read.phase === "opening" ? read.note : ""
      const view = read === null || (unread && stored(journalKey(matchId))) ? await replaySaved(matchId,new Error(unread)) : read
      if (watching === matchId) last = view
      return told(view)
    }
  }
  return {...bridge,async overview(action: string): Promise<LiveOverview> {
    const matchId = requestedMatch || saved().matchId || ""
    const offlineOverview = () => ({
      account:"",publication:"",tables:[],pending:saved().pending || "",matchId
    })
    // A saved table can open immediately from its signed history even when the
    // network config and the hub are unreachable. table() independently replays it.
    if (action === "refresh" && matchId && stored(journalKey(matchId)) && !navigator.onLine) return offlineOverview()
    try { return await bridge.overview(action) }
    catch (cause) {
      if (action === "refresh" && matchId && stored(journalKey(matchId))) return offlineOverview()
      throw cause
    }
  }}
}

let bridge: ReturnType<typeof liveBridgeFor> | undefined
/** The bridge for the game named by `?game=`. Building it touches no network. */
export function liveBridge() {
  if (bridge) return bridge
  const game = new URL(location.href).searchParams.get("game") ?? ""
  if (!GAME.test(game)) throw new Error("Invalid game ID.")
  return bridge = liveBridgeFor(game)
}
