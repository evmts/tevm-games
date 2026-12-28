import { GAME_COPY } from "./games.ts"
import type { GameKind } from "./port.ts"

/**
 * The page an invitation opens. It is index.html with another title and preview, so a chat shows
 * the game and not the whole arcade. The table stays in the fragment, which no server receives.
 */
export const INVITE_PATH = /^\/play\/(lines|takeaway|volley)$/

export const inviteLink = (origin: string, game: GameKind, id: string) => `${origin}/play/${game}#/games/t/${id}`

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

/** `html` is the built index.html. Its scripts and their pins stay as they are. */
export function invitePage(html: string, game: GameKind, origin: string): string {
  const { name, rule } = GAME_COPY[game]
  const title = `Play ${name} with me`
  const description = `Free, in the browser. No account, wallet or download. ${rule}`
  const image = `${origin}/invite/${game}.png`
  const tags = [
    ["og:type", "website"], ["og:site_name", "Base Arcade"], ["og:title", title], ["og:description", description],
    ["og:image", image], ["og:image:width", "1200"], ["og:image:height", "630"], ["og:image:alt", `A ${name} board`]
  ].map(([key, value]) => `<meta property="${key}" content="${escape(value!)}">`)
  return html
    .replace(/<meta name="description"[^>]*>/, () => `<meta name="description" content="${escape(description)}">`)
    .replace(/<title>[^<]*<\/title>/, () => [`<title>${escape(title)}</title>`, ...tags, '<meta name="twitter:card" content="summary_large_image">'].join("\n  "))
}
