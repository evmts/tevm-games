import type { MatchesPort, MatchStream, Unsubscribe } from "./port.ts"

/** Retry only the initial read-only connection. The port owns subsequent polling. */
export function subscribeLive(
  connect: () => Promise<Pick<MatchesPort, "watch">>,
  id: string,
  stream: (current: MatchStream) => void,
  error: (cause: unknown) => void,
  /** How many moves this device has already verified. */
  known = 0
): Unsubscribe {
  let closed = false
  let stop: Unsubscribe | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = 1000

  async function start() {
    try {
      const matches = await connect()
      if (closed) return
      const unsubscribe = matches.watch(
        id,
        current => {
          if (closed) return
          // Showing the shorter log would offer the player a turn that they may have signed already.
          if (current.events.length < known) return error(new Error("The game hub is missing moves that this device has saved. You can play when it has caught up."))
          known = current.events.length
          stream(current)
        },
        cause => { if (!closed) error(cause) }
      )
      if (closed) unsubscribe()
      else stop = unsubscribe
    } catch (cause) {
      if (closed) return
      error(cause)
      if (closed) return
      timer = setTimeout(start, delay)
      delay = Math.min(30000, delay * 2)
    }
  }
  void start()
  return () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    stop?.()
  }
}
