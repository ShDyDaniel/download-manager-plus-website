/** Asks once in a while, for a panel that stays open: only while its tab is looked at, and
 *  again at once when it is looked at after a while. It ends when the answer is that the
 *  sign-in has expired. A tab left open overnight asked every minute, all night. */
export function whileSeen(ask: () => Promise<unknown>, everyMs: number): () => void {
  let last = Date.now()
  let over = false
  const go = () => {
    if (over || document.hidden || Date.now() - last < everyMs - 500) return
    last = Date.now()
    ask().catch((e: { code?: string }) => {
      if (e?.code === 'auth') stop()
    })
  }
  const timer = window.setInterval(go, everyMs)
  document.addEventListener('visibilitychange', go)
  const stop = () => {
    over = true
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', go)
  }
  return stop
}
