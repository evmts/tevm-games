// The host side of the utilities: the Effect runtime over a Base RPC, the wallet port and
// the review a confirmation must match. Every rule about what a utility reads or may send
// lives in reports.vibe, chain.vibe and calls.ts.
import { publicBaseTransport } from "../wallet/base-rpc.vibe"
import { VoltaireAbiCodecLive } from "@tevm/effect/voltaire"
import { Layer, ManagedRuntime } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { classify, type CallKind, type ReviewedCall } from "./calls.ts"
import { awaitReceipt, reasonOf } from "./chain.vibe"
import { forms, initialValues, type Choice, type FieldSpec } from "./forms.ts"
import type { Indexer } from "./indexer.ts"
import { publicIndexer } from "./public-index.ts"
import { BASE_CHAIN_HEX, TOKENS } from "./registry.ts"
import { runUtility, type Report } from "./reports.vibe"

/** The part of ../wallet/browser.ts the utilities use. The wallet module owns every prompt. */
export interface WalletPort {
  snapshot(): {
    readonly address: string | null
    readonly chainId: string | null
    readonly error: string | null
    readonly pending: boolean
    readonly providers: ReadonlyArray<{ readonly id: string; readonly name: string }>
  }
  connect(id?: string): Promise<unknown>
  subscribe(listener: () => void): () => void
  /** Submits exactly `call` from `account` on Base and returns the transaction hash. */
  send(call: ReviewedCall, account: string): Promise<string>
}

export interface WalletView {
  /** The connected account, lower-case, or "". */
  readonly account: string
  readonly onBase: boolean
  readonly pending: boolean
  readonly error: string
  readonly providers: ReadonlyArray<Choice>
  /** Changes whenever anything above changes. */
  readonly stamp: string
}
export interface FieldView extends FieldSpec {
  readonly value: string
}
/** A report as the page holds it. `ticket` names the review a confirmation refers to. */
export interface ReportView extends Report {
  readonly ticket: string
}
export interface ReceiptView {
  readonly hash: string
  /** "confirmed", "reverted" or "pending". */
  readonly status: string
  readonly account: string
}

export interface SessionOptions {
  readonly rpc: string
  readonly indexer?: Indexer
  readonly wallet: WalletPort
  /** The page's `location.hash`, for prefilled forms and shareable links. */
  readonly hash?: () => string
  /** The page URL without its hash. */
  readonly page?: () => string
  /** Seconds since the epoch. */
  readonly now?: () => number
}

/** Which transaction shapes each signing utility may submit. */
const PERMITTED: Readonly<Record<string, ReadonlyArray<CallKind>>> = {
  send: ["send-eth", "send-usdc"],
  wrap: ["wrap"],
  unwrap: ["unwrap"],
  revoke: ["revoke"]
}
/** Fees and balances in a review go stale. After this many seconds it must be read again. */
const REVIEW_SECONDS = 120

/**
 * The hash route of utility `target`, shaped like the route the page is on. A page at
 * `#/tools/request` links to `#/tools/send`; any other page links to `#/utilities/send`.
 */
export function routeFor(hash: string, current: string, target: string): string {
  const path = hash.split("?")[0] ?? ""
  return (path.endsWith("/" + current) ? path.slice(0, path.length - current.length) : "#/apps/") + target
}

export function makeSession(options: SessionOptions) {
  const { wallet } = options
  const now = options.now ?? (() => Math.floor(Date.now() / 1000))
  const hash = options.hash ?? (() => "")
  const page = options.page ?? (() => "")
  // JSON-RPC endpoints accept Content-Type in a CORS preflight and can reject traceparent.
  const http = Layer.mergeAll(FetchHttpClient.layer, Layer.succeed(HttpClient.TracerPropagationEnabled, false))
  const runtime = ManagedRuntime.make(Layer.mergeAll(Layer.provideMerge(publicBaseTransport(options.rpc), http), VoltaireAbiCodecLive))
  const memory = new Map<string, string>()
  const reviews = new Map<string, { ticket: string; call: ReviewedCall; account: string; at: number }>()
  let issued = 0

  const guard = <A>(work: Promise<A>): Promise<A> => work.catch(cause => { throw new Error(reasonOf(cause)) })

  function walletView(): WalletView {
    const state = wallet.snapshot()
    const account = state.address === null ? "" : state.address.toLowerCase()
    const view = {
      account,
      onBase: state.chainId === BASE_CHAIN_HEX,
      pending: state.pending,
      error: state.error ?? "",
      providers: state.providers.map(provider => ({ value: provider.id, label: provider.name }))
    }
    return { ...view, stamp: JSON.stringify(view) }
  }

  return {
    /** The fields of utility `id`, prefilled from the query of the page's hash route. */
    fields(id: string): ReadonlyArray<FieldView> {
      const query = hash().split("?")[1] ?? ""
      const values = initialValues(id, new URLSearchParams(query))
      return (forms[id]?.fields ?? []).map(field => ({ ...field, value: values[field.key] ?? field.initial }))
    },

    wallet: walletView,

    /** Resolves with the wallet's state as soon as it differs from `stamp`. */
    nextWallet(stamp: string, signal?: AbortSignal): Promise<WalletView> {
      return new Promise(resolve => {
        const first = walletView()
        if (first.stamp !== stamp) { resolve(first); return }
        const stop = wallet.subscribe(() => {
          const next = walletView()
          if (next.stamp === stamp) return
          stop()
          resolve(next)
        })
        signal?.addEventListener("abort", stop, { once: true })
      })
    },

    /** Opens the wallet to connect. `provider` is one of `WalletView.providers`, or "". */
    async connect(provider: string): Promise<WalletView> {
      await guard(wallet.connect(provider === "" ? undefined : provider).then(() => undefined))
      return walletView()
    },

    /** Read utility `id`. A report with a review replaces any earlier review of that utility. */
    async run(id: string, values: Readonly<Record<string, string>>): Promise<ReportView> {
      reviews.delete(id)
      const state = wallet.snapshot()
      const account = state.address !== null && state.chainId === BASE_CHAIN_HEX ? state.address.toLowerCase() : null
      const cursor = values["before"], anchor = values["asOf"]
      if ((cursor!==undefined || anchor!==undefined) && (!/^\d{1,17}$/.test(cursor??"") || !/^\d{1,17}$/.test(anchor??""))) {
        throw new Error("Invalid Base discovery page.")
      }
      const indexer = options.indexer ?? publicIndexer(effect=>runtime.runPromise(effect),TOKENS,
        cursor!==undefined && anchor!==undefined ? {before:BigInt(cursor),asOf:BigInt(anchor)} : {})
      const outcome = await guard(runtime.runPromise(runUtility(id, {
        account, values, indexer, memory, now: now(),
        link: (target, params) => page() + routeFor(hash(), id, target) + "?" + new URLSearchParams(params).toString()
      })))
      issued += 1
      const ticket = id + ":" + issued
      if (outcome.call !== null && account !== null) reviews.set(id, { ticket, call: outcome.call, account, at: now() })
      return { ...outcome.report, ticket }
    },

    /**
     * Submit the transaction of the review the player is looking at. The review is used once.
     * Its bytes are classified again here, so only the shapes in calls.ts for this utility
     * ever reach the wallet. The wallet module checks the account and the chain at this press.
     */
    async confirm(id: string, ticket: string): Promise<ReceiptView> {
      const held = reviews.get(id)
      reviews.delete(id)
      if (held === undefined || held.ticket !== ticket) {
        throw new Error("This review is out of date. Review the transaction again. Nothing was sent.")
      }
      if (now() - held.at > REVIEW_SECONDS) {
        throw new Error("This review is more than two minutes old, so its fee and balances may have changed. Review again. Nothing was sent.")
      }
      const kind = classify(held.call)
      if (kind === null || !(PERMITTED[id] ?? []).includes(kind)) {
        throw new Error("This is not a transaction this utility may send. Nothing was sent.")
      }
      const sent = await guard(wallet.send(held.call, held.account))
      if (typeof sent !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(sent)) {
        throw new Error("The wallet returned no transaction hash. Check your wallet's activity before trying again.")
      }
      // The transaction is out. From here a failure to read Base must not look like a failure to send.
      const status = await runtime.runPromise(awaitReceipt(sent)).catch(() => "pending")
      return { hash: sent.toLowerCase(), status, account: held.account }
    },

    dispose: () => runtime.dispose()
  }
}

export type Session = ReturnType<typeof makeSession>

let installed: Session | null = null
export const installSession = (session: Session): void => { installed = session }
/** The session of the running app. index.ts installs it before the first utility mounts. */
export const session = (): Session => {
  if (installed === null) throw new Error("The utilities session is not installed.")
  return installed
}
