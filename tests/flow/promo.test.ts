// The panel's offers in the desktop app: who may change them, what is refused, and that
// what was saved comes back as it was.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
const w = await import('./world.ts')
const { db } = w
console.error = console.warn = () => {}
const admin = async (action: string, body: object = {}) => w.api(action, await w.adminBody(body))
const say = (n: string) => ({ title: `כותרת ${n}`, text: `טקסט ${n}` })
const promo = () => ({
  big: { on: true, every: 14, unit: 'days', after: 10, ...say('גדולה') },
  tab: { on: false, every: 6, unit: 'hours', after: 0, basicToo: true, tools: Object.fromEntries(['sync', 'music-editor', 'revisions', 'deliveries', 'timetrack'].map((t) => [t, { on: t !== 'sync', ...say(t) }])) },
})
const kept = async () => (await db.doc('appConfig/global').get()).data() ?? {}
beforeEach(() => w.resetWorld())
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

test('never set: nothing is invented', async () => {
  await db.doc('appConfig/global').set({ betaMode: false })
  assert.equal((await admin('admin-get-app-config')).json.promo, null)
})
test('saved as it is, read back as it is, and nothing else is touched', async () => {
  await db.doc('appConfig/global').set({ betaMode: true, planMode: 'hybrid' })
  assert.equal((await admin('admin-set-app-config', { promo: { ...promo(), extra: 1 } })).status, 200)
  const d = await kept()
  assert.deepEqual(d.promo, promo())
  assert.equal(d.betaMode, true)
  assert.deepEqual((await admin('admin-get-app-config')).json.promo, promo())
})
test('what can not be shown is refused, and the old one stays', async () => {
  await admin('admin-set-app-config', { promo: promo() })
  const p = promo()
  for (const bad of [null, {}, { ...p, big: { ...p.big, every: 0 } }, { ...p, big: { ...p.big, title: ' ' } }, { ...p, tab: { ...p.tab, unit: 'weeks' } }, { ...p, tab: { ...p.tab, tools: {} } }, { ...p, big: { ...p.big, text: 'א'.repeat(161) } }])
    assert.equal((await admin('admin-set-app-config', { promo: bad })).status, 400)
  assert.deepEqual((await kept()).promo, p)
})
test('"show it on mine": the time is of the server, half a request is refused', async () => {
  const t0 = Date.now()
  assert.equal((await admin('admin-set-app-config', { promoShow: { kind: 'tab', tab: 'sync', at: 5, ...say('א') } })).status, 200)
  const s = (await kept()).promoShow
  assert.ok(s.at >= t0 && s.at <= Date.now())
  assert.deepEqual({ ...s, at: 0 }, { kind: 'tab', tab: 'sync', at: 0, ...say('א') })
  for (const bad of [{ kind: 'tab', tab: 'x', ...say('א') }, { kind: 'big', tab: 'sync', title: 'x' }, { tab: 'sync', ...say('א') }]) assert.equal((await admin('admin-set-app-config', { promoShow: bad })).status, 400)
})
test('only an admin, with the fingerprint', async () => {
  const b = (await w.adminBody({ promo: promo() })) as Record<string, unknown>
  assert.equal((await w.api('admin-set-app-config', { promo: promo() })).status, 403)
  assert.equal((await w.api('admin-set-app-config', { ...b, stepUpToken: '' })).status, 403)
  assert.equal((await kept()).promo, undefined)
})
