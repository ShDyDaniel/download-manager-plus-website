import test, { mock } from 'node:test'
import assert from 'node:assert/strict'

// The panel's live numbers: asked for only while its tab is looked at. On 2026-12-30 a tab
// left open had asked every minute all night, also after its sign-in had expired.
const on: Record<string, () => void> = {}
const doc = {
  hidden: false,
  addEventListener: (k: string, f: () => void) => (on[k] = f),
  removeEventListener: (k: string) => delete on[k],
}
Object.assign(globalThis, { document: doc, window: globalThis })
const { whileSeen } = await import('../src/lib/whileSeen.ts')
const pass = (ms: number) => {
  for (let t = 0; t < ms; t += 1000) mock.timers.tick(1000)
}
const show = (seen: boolean) => {
  doc.hidden = !seen
  on.visibilitychange?.()
}

test('rests while hidden, asks at once on return, ends when the sign-in expired', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  let n = 0
  let fail: Error | null = null
  whileSeen(async () => {
    n++
    if (fail) throw fail
  }, 30_000)
  pass(90_000)
  assert.equal(n, 3)
  show(false)
  pass(8 * 3600_000)
  assert.equal(n, 3, 'a hidden tab asks nothing')
  show(true)
  assert.equal(n, 4, 'at once when it is looked at')
  show(false)
  show(true)
  assert.equal(n, 4, 'but not on every flip')
  fail = Object.assign(new Error('expired'), { code: 'auth' })
  pass(30_000)
  await new Promise((r) => setImmediate(r))
  assert.equal(n, 5)
  pass(3600_000)
  show(false)
  show(true)
  assert.equal(n, 5, 'over')
  mock.timers.reset()
})
