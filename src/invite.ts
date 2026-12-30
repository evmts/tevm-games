import { GAME_COPY } from "./games.ts"
import type { GameKind } from "./port.ts"

/**
 * The page an invitation opens. It is index.html with another title and preview, so a chat shows
 * the game and not the whole arcade. The table stays in the fragment, which no server receives.
 */
export const INVITE_PATH = /^\/play\/(lines|takeaway|volley)$/

const inviteUrl = (origin: string, game: GameKind) => `${origin}/play/${game}`
export const inviteLink = (origin: string, game: GameKind, id: string) => `${inviteUrl(origin, game)}#/games/t/${id}`

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

/** `html` is the built index.html. Its scripts and their pins stay as they are. */
export function invitePage(html: string, game: GameKind, origin: string): string {
  const { name, rule } = GAME_COPY[game]
  const title = `Play ${name} with me`
  const description = `Free, in the browser. No account, wallet or download. ${rule}`
  const image = `${origin}/invite/${game}.png`
  const alt = `A ${name} board`
  // Reuse the homepage's tags so readers that choose the first or last value agree.
  const preview = new Map([
    ["description", description], ["og:url", inviteUrl(origin, game)],
    ["og:title", title], ["twitter:title", title],
    ["og:description", description], ["twitter:description", description],
    ["og:image", image], ["twitter:image", image],
    ["og:image:alt", alt], ["twitter:image:alt", alt]
  ])
  return html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escape(title)}</title>`)
    .replace(/(<meta (?:name|property)="([^"]+)" content=")[^"]*"/g, (tag, prefix, key) => {
      const value = preview.get(key)
      return value === undefined ? tag : `${prefix}${escape(value)}"`
    })
}
