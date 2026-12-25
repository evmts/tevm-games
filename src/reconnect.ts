/**
 * Runs `connect` until it succeeds. After a failure it reports the error, then tries again when `online` fires or after
 * a pause that doubles from `pause` up to 30 seconds. The returned function ends the wait and every later attempt.
 */
export function untilConnected(
  connect: () => Promise<void>, failed: (error: unknown) => void, page: EventTarget, pause = 2000
): () => void {
  let stopped = false
  let wake = () => {}
  void (async () => {
    for (let wait = pause; !stopped; wait = Math.min(wait * 2, 30_000)) {
      try { return await connect() } catch (error) {
        if (stopped) return
        failed(error)
      }
      await new Promise<void>(resolve => {
        wake = () => { clearTimeout(timer); page.removeEventListener("online", wake); resolve() }
        const timer = setTimeout(wake, wait)
        page.addEventListener("online", wake)
      })
    }
  })()
  return () => { stopped = true; wake() }
}
