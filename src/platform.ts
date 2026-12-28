import { INVITE_PATH, inviteLink } from "./invite.ts"
import type { GameKind } from "./port.ts"
import type { Platform } from "./state/store.ts"

const web = typeof location !== "undefined" && location.protocol.startsWith("http")

/**
 * An invitation page keeps its path only while it shows its table. Without one, as when a chat
 * drops the end of the link, it leads to the games.
 */
export function settleAddress() {
  if (!INVITE_PATH.test(location.pathname) || location.hash.startsWith("#/games/t/")) return
  history.replaceState(history.state, "", "/" + (location.hash || "#/games"))
}

declare const __ARCADE_REPLAY_SHA256__: string

/** The browser implementation of the store's side effects. */
export const browserPlatform: Platform = {
  readStorage(key) {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  writeStorage(key, value) {
    try {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    } catch {
      // Storage can be blocked. The app works without it.
    }
  },
  applyTheme(theme) {
    if (theme === "system") delete document.documentElement.dataset["theme"]
    else document.documentElement.dataset["theme"] = theme
  },
  copyText(text) {
    return navigator.clipboard.writeText(text)
  },
  origin: typeof location === "undefined" ? "" : web ? location.origin + "/" : location.origin + location.pathname,
  ...(web
    ? {
      tableLink: (game: GameKind, id: string) => inviteLink(location.origin, game, id),
      // One space and an asterisk: a page collapses the two spaces of the other checksum format.
      checkCommand: (file: string) => `curl -fsSO ${location.origin}/downloads/replay.mjs && ` +
        `echo '${__ARCADE_REPLAY_SHA256__} *replay.mjs' | shasum -a 256 -c - && node replay.mjs ${file}`
    }
    : {}),
  showTable(id, game) {
    const next = id === null ? (web ? "/#/games/play" : "#/games/play") : web ? inviteLink(location.origin, game, id) : "#/games/t/" + id
    if (new URL(next, location.href).href !== location.href) history.replaceState(history.state, "", next)
  },
  ...(typeof navigator !== "undefined" && typeof navigator.share === "function"
    ? { share: (url: string, text: string) => navigator.share({ url, text }) }
    : {}),
  saveFile(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }))
    const link = document.createElement("a")
    link.href = url
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  },
  pickFile() {
    return new Promise((resolve) => {
      const input = document.createElement("input")
      input.type = "file"
      input.accept = ".json,application/json"
      input.addEventListener("cancel", () => resolve(null))
      input.addEventListener("change", () => {
        const file = input.files?.[0]
        // A record is a few kilobytes. Anything larger is another file.
        if (!file || file.size > 1_000_000) return resolve(file ? "" : null)
        file.text().then(resolve, () => resolve(""))
      })
      input.click()
    })
  }
}
