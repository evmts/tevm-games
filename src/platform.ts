import type { Platform } from "./state/store.ts"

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
  }
}
