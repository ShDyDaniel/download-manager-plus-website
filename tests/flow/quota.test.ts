// Who gets what from api/revisions.ts: the plan of an account, what a blocked one is
// refused, and that quota is given back only for runs, and not without end.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
Object.assign(process.env, { R2_ACCOUNT_ID: 'a'.repeat(32), R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'media' })
const w = await import('./world.ts')
const { db } = w
const revisions = (await import('../../api/revisions.ts')).default as unknown as (req: object, res: object) => Promise<unknown>

console.error = console.warn = () => {}
const UID = 'user-1', EMAIL = 'someone@example.com'
type R = { status: number; json: Record<string, unknown> }
const ask = (action: string, body: object = {}, uid = UID): Promise<R> =>
  new Promise((resolve, reject) => {
    const out: R = { status: 200, json: {} }
    const res = { setHeader: () => res, getHeader: () => undefined, status: (n: number) => ((out.status = n), res), json: (j: R['json']) => ((out.json = j), resolve(out), res), send: () => (resolve(out), res), end: () => (resolve(out), res) }
    revisions({ method: 'POST', query: { action }, headers: {}, body: { sessionToken: w.session(uid, EMAIL), ...body } }, res).catch(reject)
  })
const day = 86_400_000, at = (days: number) => new Date(Date.now() + days * day).toISOString()
const key = (id: string, x: object) => db.doc(`productKeys/${id}`).set({ redeemedBy: UID, ...x })

beforeEach(async () => {
  await w.resetWorld()
  for (const c of ['musicUsage', 'quoteUsage', 'transcriptionQuota', 'transcriptionGrants']) for (const d of (await db.collection(c).get()).docs) await d.ref.delete()
  await w.makeUser(UID, EMAIL)
  await db.doc(`users/${UID}`).set({ uid: UID, email: EMAIL, role: 'user', subscription: 'free' })
  await db.doc('appConfig/tiers').set({ tiers: { free: { transcriptionMonthlySec: 300, quotesPerMonth: 1, musicSeparationsPerMonth: 2 } } })
})
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

test('the plan is the best live key, whatever old ones are beside it', async () => {
  assert.equal((await ask('check-pro')).json.tier, 'free')
  await key('AAAA-OLD', { tier: 'ultra', expiresAt: at(-40), subscriptionStatus: 'cancelled' })
  assert.equal((await ask('check-pro')).json.tier, 'free')
  await key('ZZZZ-LIVE', { tier: 'pro', expiresAt: at(20), subscriptionStatus: 'active' })
  assert.equal((await ask('check-pro')).json.tier, 'pro')
  await key('MMMM-LIVE', { tier: 'basic', expiresAt: at(20) })
  assert.equal((await ask('check-pro')).json.tier, 'pro')
})

test('a blocked account gets no plan and no quota, also with a live key', async () => {
  await key('ZZZZ-LIVE', { tier: 'ultra', expiresAt: at(20) })
  await db.doc(`users/${UID}`).update({ blocked: true })
  for (const [action, body] of [['check-pro', {}], ['transcription-quota-grant', { requestedSec: 60 }], ['quote-consume', {}], ['music-quota-consume', {}], ['model-key', { system: 'transcribe', deviceId: 'a'.repeat(32) }]] as const) {
    const r = await ask(action, body)
    assert.equal(r.status, 403, action)
    assert.equal(r.json.ok, false, action)
  }
})

test('one quote a month on the free plan', async () => {
  assert.equal((await ask('quote-consume')).status, 200)
  const r = await ask('quote-consume')
  assert.equal(r.status, 403)
  assert.equal(r.json.quotaExceeded, true)
})

test('a separation is given back once, only after a run, and not without end', async () => {
  assert.equal((await ask('music-quota-consume')).json.used, 1)
  await ask('music-quota-refund')
  assert.equal((await ask('music-quota-status')).json.used, 0)
  assert.equal((await ask('music-quota-consume')).json.used, 1)
  assert.equal((await ask('music-quota-consume')).json.used, 2)
  await ask('music-quota-refund')
  await ask('music-quota-refund')
  assert.equal((await ask('music-quota-status')).json.used, 1, 'two returns for one run')
  for (let i = 0; i < 40; i++) {
    if ((await ask('music-quota-consume')).status !== 200) break
    await ask('music-quota-refund')
  }
  assert.equal((await ask('music-quota-consume')).status, 403)
})

test('unused transcription time comes back; saying "nothing" every time ends', async () => {
  const run = async (used: number) => {
    const g = await ask('transcription-quota-grant', { requestedSec: 300 })
    if (g.json.grantId) await ask('transcription-quota-settle', { grantId: g.json.grantId, actualSec: used })
    return Number(g.json.allowedSec)
  }
  assert.equal(await run(40), 300)
  assert.equal(await run(0), 260)
  assert.equal(await run(60), 260)
  let n = 0
  while (n < 60 && (await run(0)) > 0) n++
  assert.ok(n >= 20 && n < 30, `returned ${n} times`)
})

test('a settled reservation cannot be settled again', async () => {
  const g = await ask('transcription-quota-grant', { requestedSec: 200 })
  await ask('transcription-quota-settle', { grantId: g.json.grantId, actualSec: 200 })
  await ask('transcription-quota-settle', { grantId: g.json.grantId, actualSec: 0 })
  assert.equal((await ask('transcription-quota-grant', { requestedSec: 300 })).json.allowedSec, 100)
})

test('a transcription deleted on one computer: gone from the account, and the other computer is told', async () => {
  const run = { id: 'run1', createdAt: Date.now(), updatedAt: Date.now(), name: 'x' }
  const first = await ask('history-sync', { entries: [run] })
  assert.equal(first.status, 200, JSON.stringify(first.json))
  assert.equal((first.json.upload as { id: string }[])[0].id, 'run1')
  assert.equal((await ask('history-sync', { entries: [run], confirmed: ['run1'] })).json.ok, true)
  // Another computer: it is offered.
  assert.equal((((await ask('history-sync', { entries: [] })).json.download as { id: string }[])[0]).id, 'run1')
  const del = await ask('history-sync', { entries: [], deleted: ['run1'] })
  assert.deepEqual([del.json.index, del.json.download, del.json.gone], [[], [], []])
  // The other one still holds it: told to delete, and can't bring it back.
  const other = await ask('history-sync', { entries: [run] })
  assert.deepEqual([other.json.gone, other.json.upload, other.json.index], [['run1'], [], []])
})
