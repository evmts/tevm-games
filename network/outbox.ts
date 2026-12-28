/**
 * Signed moves the hub has not confirmed, one per match. A signature is saved here before it is
 * sent. After a lost answer, an outage or a reload the same bytes go out again: the player is not
 * asked to sign twice, and can never sign two different moves for one turn.
 */
import type { WireEvent } from "./wire.vibe"

export interface Outbox {
  /** The saved event, not yet validated, or null. */
  read(matchId: string): unknown
  save(matchId: string, event: WireEvent): void
  clear(matchId: string): void
}

/** Synchronous text storage, such as localStorage behind a try block. */
export interface TextStorage {
  get(key: string): string | null
  set(key: string, value: string | null): void
}

/** Keeps a copy in memory, so a browser that refuses storage still never signs twice in one visit. */
export function storedOutbox(storage: TextStorage, prefix = "arcade.signed.v1."): Outbox {
  const memory = new Map<string, WireEvent>()
  return {
    read(matchId) {
      try {
        const text = storage.get(prefix + matchId)
        if (text !== null) return JSON.parse(text)
      } catch { /* Unreadable storage is empty storage. */ }
      return memory.get(matchId) ?? null
    },
    save(matchId, event) {
      memory.set(matchId, event)
      try { storage.set(prefix + matchId, JSON.stringify(event)) } catch { /* `memory` holds it. */ }
    },
    clear(matchId) {
      memory.delete(matchId)
      try { storage.set(prefix + matchId, null) } catch { /* A decided move is ignored when read again. */ }
    }
  }
}

export const memoryOutbox = (): Outbox => storedOutbox({ get: () => null, set: () => {} })
