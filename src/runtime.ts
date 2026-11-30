/**
 * The one ArcadeStore of the running app. `entry.ts` installs it before the
 * Effect UI component mounts; the component and its command read it here.
 */
import type { ArcadeStore } from "./state/store.ts"

let installed: ArcadeStore | null = null

export const installStore = (store: ArcadeStore): void => {
  installed = store
}

export const arcade = (): ArcadeStore => {
  if (installed === null) throw new Error("ArcadeStore is not installed. Call installStore first.")
  return installed
}
