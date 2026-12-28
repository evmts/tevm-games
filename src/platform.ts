import type { Platform } from "./state/store.ts"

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
  origin: typeof location === "undefined" ? "" : location.origin + location.pathname,
  ...(typeof location !== "undefined" && location.protocol.startsWith("http")
    ? {
      // One space and an asterisk: a page collapses the two spaces of the other checksum format.
      checkCommand: (file: string) => `curl -fsSO ${location.origin}/downloads/replay.mjs && ` +
        `echo '${__ARCADE_REPLAY_SHA256__} *replay.mjs' | shasum -a 256 -c - && node replay.mjs ${file}`
    }
    : {}),
  showTable(id) {
    const next = id === null ? "#/games/play" : "#/games/t/" + id
    if (location.hash !== next) history.replaceState(history.state, "", next)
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
