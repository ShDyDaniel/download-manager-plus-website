// A blocked user, and every way back in: the old session, a new sign-in, another account
// on the same computer, the same mailbox written differently, the trial, a key, a purchase,
// the models. And that whoever isn't blocked isn't touched.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
const w = await import('./world.ts')
const { db } = w
const { getAuth } = await import('firebase-admin/auth')
const { getApps } = await import('firebase-admin/app')
const auth = getAuth(getApps().find((a) => a.name === '[DEFAULT]')!)
const load = async (p: string) => (await import(p)).default as (req: object, res: object) => Promise<unknown>
const revisions = await load('../../api/revisions.ts'), trial = await load('../../api/start-trial.ts'), redeem = await load('../../api/keys/redeem.ts')
console.error = console.warn = () => {}
process.env.CRON_SECRET = 'cron-test'

type R = { status: number; json: Record<string, any> }
const call = (h: typeof revisions, action: string, body: object): Promise<R> =>
  new Promise((resolve, reject) => {
    const out: R = { status: 200, json: {} }
    const res: any = { statusCode: 200, setHeader: () => res, getHeader: () => undefined, status: (n: number) => ((out.status = res.statusCode = n), res), json: (j: R['json']) => ((out.json = j), resolve(out), res), send: () => (resolve(out), res), end: () => (resolve(out), res) }
    h({ method: 'POST', query: { action }, headers: {}, body }, res).catch(reject)
  })
const PC = 'a'.repeat(32), PC2 = 'b'.repeat(32), OTHER = 'c'.repeat(32)
const BAD = { uid: 'bad', email: 'bad.person@gmail.com' }, GOOD = { uid: 'good', email: 'good@example.com' }
const app = (u: typeof BAD, x: object = {}) => ({ idToken: w.idToken(u.uid, u.email, 60), ...x })
const site = (u: typeof BAD, x: object = {}) => ({ sessionToken: w.session(u.uid, u.email), ...x })
const claim = (u: typeof BAD, deviceId: string) => w.api('device-claim', { idToken: w.idToken(u.uid, u.email), deviceId }) // a sign-in of this moment
const admin = async (blocked: boolean, uid = BAD.uid) => w.api('admin-set-user-blocked', await w.adminBody({ uid, blocked }))
const nightly = (secret = 'cron-test') => w.api('enforce-blocks', {}, { authorization: `Bearer ${secret}` })
const user = async (uid = BAD.uid) => (await db.doc(`users/${uid}`).get()).data()!

beforeEach(async () => {
  await w.resetWorld()
  for (const u of [BAD, GOOD]) await w.makeUser(u.uid, u.email)
  await auth.deleteUser('new').catch(() => {})
  await db.doc(`users/${BAD.uid}`).update({ devices: { [PC]: { claimedAt: '2026-01-01T00:00:00Z', lastSeenAt: '' } }, deviceId: PC, uid: BAD.uid })
  await db.doc('trialFingerprints/device_old').set({ uid: BAD.uid, email: BAD.email, deviceId: PC2 })
})
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

test('before the block everything answers, so the refusals below mean something', async () => {
  assert.equal((await claim(BAD, PC)).status, 200)
  for (const b of [app(BAD), site(BAD)]) {
    assert.equal((await call(revisions, 'check-pro', b)).status, 200)
    assert.equal((await call(revisions, 'list-groups-owner', b)).status, 200)
    assert.equal((await call(revisions, 'model-key', { ...b, system: 'transcribe', deviceId: PC })).status, 200)
    assert.equal((await w.api('prefs-pull', b)).status, 200)
  }
  assert.equal((await call(trial, '', app(BAD, { deviceId: PC, check: true }))).json.eligible, true)
})

test('blocked: the sign-in is closed, and tokens from before are dead too', async () => {
  const before = [app(BAD), site(BAD)] as { idToken: string }[]
  const r = await admin(true)
  assert.deepEqual([r.status, r.json.ok, r.json.stillPaying], [200, true, 0])
  // The app is told that it is a block, so it stops by itself.
  const told = await call(revisions, 'check-pro', before[0])
  assert.deepEqual([told.status, told.json.blocked], [403, true])
  const [h, , sig] = before[0].idToken.split('.')
  const forged = await call(revisions, 'check-pro', { idToken: [h, 'bm90LWpzb24', sig].join('.') })
  assert.deepEqual([forged.status, forged.json.blocked], [401, undefined])
  const a = await auth.getUser(BAD.uid)
  assert.equal(a.disabled, true)
  assert.deepEqual([(await user()).blocked, (await user()).blockApplied], [true, true])
  for (const b of [...before, app(BAD), site(BAD)]) {
    for (const action of ['check-pro', 'list-groups-owner', 'list-rounds-owner', 'firebase-custom-token', 'quote-consume', 'music-quota-consume', 'transcription-quota-grant', 'history-sync', 'ai-chat', 'delivery-list', 'create-project', 'transcription-models', 'access-token', 'support-create'])
      assert.ok([401, 403].includes((await call(revisions, action, { ...b, requestedSec: 60 })).status), action)
    assert.ok([401, 403].includes((await call(revisions, 'model-key', { ...b, system: 'transcribe', deviceId: PC })).status))
    for (const action of ['prefs-pull', 'device-list', 'device-release-request-code', 'device-claim']) assert.ok([401, 403].includes((await w.api(action, { ...b, deviceId: PC })).status), action)
    assert.ok([401, 403].includes((await call(redeem, '', { ...b, key: 'AAAA-BBBB-CCCC-DDDD' })).status))
  }
  assert.equal((await call(trial, '', app(BAD, { deviceId: PC }))).status, 401)
})

test('another account on any computer of the blocked one is refused, and the owner is told once', async () => {
  await admin(true)
  for (const pc of [PC, PC2]) {
    const r = await claim(GOOD, pc)
    assert.deepEqual([r.status, r.json.error], [403, 'device_blocked'])
    assert.equal((await call(revisions, 'model-key', app(GOOD, { system: 'transcribe', deviceId: pc }))).status, 403)
    assert.equal((await call(trial, '', app(GOOD, { deviceId: pc }))).status, 403)
    assert.equal((await call(trial, '', app(GOOD, { deviceId: pc, check: true }))).json.eligible, false)
  }
  assert.equal((await user(GOOD.uid)).devices, undefined)
  assert.equal(w.telegrams.filter((t) => t.includes(GOOD.email)).length, 1)
})

test('the same mailbox written differently: no sign-up, no sign-in, no purchase', async () => {
  await admin(true)
  for (const email of ['bad.person@gmail.com', 'badperson@gmail.com', 'b.a.d.person+new@gmail.com', 'BadPerson@googlemail.com']) {
    assert.equal((await w.api('signup-request-code', { email })).status, 403, email)
    assert.equal((await w.api('create-subscription', { plan: 'monthly', tier: 'pro', email })).status, 403, email)
  }
  await w.makeUser('new', 'badperson+x@gmail.com')
  assert.equal((await claim({ uid: 'new', email: 'badperson+x@gmail.com' }, OTHER)).status, 403)
})

test('whoever has nothing to do with it goes on as before', async () => {
  await admin(true)
  assert.equal((await claim(GOOD, OTHER)).status, 200)
  assert.equal((await call(revisions, 'check-pro', app(GOOD))).status, 200)
  assert.equal((await call(revisions, 'model-key', site(GOOD, { system: 'transcribe', deviceId: OTHER }))).status, 200)
  assert.equal((await call(trial, '', app(GOOD, { deviceId: OTHER }))).status, 200)
})

test('lifting the block opens everything again', async () => {
  await admin(true)
  assert.equal((await claim(GOOD, PC)).status, 403)
  assert.equal((await admin(false)).status, 200)
  assert.equal((await auth.getUser(BAD.uid)).disabled, false)
  assert.equal((await db.collection('bans').get()).size, 0)
  assert.equal((await call(revisions, 'check-pro', app(BAD))).status, 401, 'a token from before the block stays dead')
  assert.equal((await claim(BAD, PC)).status, 200)
  assert.equal((await call(revisions, 'check-pro', site(BAD))).status, 200)
  assert.equal((await claim(GOOD, PC)).status, 200)
})

test('two blocked accounts on one computer: lifting one does not open it', async () => {
  await db.doc(`users/${GOOD.uid}`).update({ devices: { [PC]: { claimedAt: '2026-01-01T00:00:00Z', lastSeenAt: '' } } })
  await admin(true), await admin(true, GOOD.uid)
  await admin(false)
  assert.equal((await claim(BAD, PC)).status, 403)
  await admin(false, GOOD.uid)
  assert.equal((await claim(BAD, PC)).status, 200)
})

test('at night: what was only marked is closed, and a mark that vanished comes back', async () => {
  await db.doc(`users/${BAD.uid}`).update({ blocked: true, blockReason: 'quota-abuse' })
  assert.equal((await nightly('wrong')).status, 403)
  assert.equal((await auth.getUser(BAD.uid)).disabled, false)
  assert.deepEqual((await nightly()).json, { ok: true, applied: 1, restored: 0, failed: 0 })
  assert.equal((await auth.getUser(BAD.uid)).disabled, true)
  assert.equal((await claim(GOOD, PC)).status, 403)
  assert.deepEqual((await nightly()).json, { ok: true, applied: 0, restored: 0, failed: 0 })
  await db.doc(`users/${BAD.uid}`).update({ blocked: false })
  assert.equal((await claim(BAD, PC)).status, 401, 'removing the mark opens nothing')
  assert.deepEqual((await nightly()).json, { ok: true, applied: 0, restored: 1, failed: 0 })
  assert.equal((await user()).blocked, true)
  assert.equal(w.telegrams.filter((t) => t.includes('החסימה הוחזרה')).length, 1)
  // From the panel it is really lifted, and stays so.
  await admin(false)
  assert.deepEqual((await nightly()).json, { ok: true, applied: 0, restored: 0, failed: 0 })
  assert.equal((await auth.getUser(BAD.uid)).disabled, false)
})

test('whoever was marked before is closed when the panel is opened, or at the first contact', async () => {
  await db.doc(`users/${BAD.uid}`).update({ blocked: true })
  assert.equal((await w.api('admin-list-users', await w.adminBody({}))).status, 200)
  assert.equal((await auth.getUser(BAD.uid)).disabled, true)
  await db.doc(`users/${GOOD.uid}`).update({ blocked: true })
  assert.equal((await claim(GOOD, OTHER)).status, 403)
  assert.equal((await auth.getUser(GOOD.uid)).disabled, true)
})

test('the app asks if the account is open: yes, blocked, or nobody, and the answer is signed', async () => {
  const crypto = await import('node:crypto')
  const key = crypto.createPublicKey({ key: Buffer.from((await call(revisions, 'answer-key', {})).json.key, 'base64'), format: 'der', type: 'spki' })
  const ask = async (action: string, body: object) => {
    const nonce = crypto.randomBytes(16).toString('hex'), r = await call(revisions, action, { ...body, nonce })
    const good = (n = nonce, status = r.status, said = r.json.said) => crypto.verify(null, Buffer.from(`${action}\n${n}\n${status}\n${said}`), key, Buffer.from(r.json.sig, 'base64'))
    assert.equal(good(), true)
    assert.deepEqual([good('0'.repeat(32)), good(nonce, 299), good(nonce, r.status, '{"ok":true,"x":1}')], [false, false, false])
    return [r.status, JSON.parse(r.json.said)]
  }
  const t = app(BAD)
  assert.deepEqual(await ask('account-open', t), [200, { ok: true }])
  assert.equal((await ask('check-pro', t))[1].tier, 'free')
  assert.equal((await ask('account-open', { idToken: 'x.y.z' }))[0], 401)
  assert.equal((await ask('account-open', site(BAD)))[0], 401)
  await admin(true)
  const [status, said] = await ask('account-open', t)
  assert.deepEqual([status, said.blocked], [403, true])
  // Without the number the answer is as it was, for the versions that are out.
  assert.equal((await call(revisions, 'check-pro', app(GOOD))).json.tier, 'free')
})

test('a subscription that goes on charging is said, in the panel and in Telegram', async () => {
  await db.doc('productKeys/K1').set({ redeemedBy: BAD.uid, subscriptionId: 'I-1', subscriptionStatus: 'active' })
  assert.equal((await admin(true)).json.stillPaying, 1)
  assert.equal(w.telegrams.filter((t) => t.includes('החיוב ממשיך')).length, 1)
})

test('only an admin with the fingerprint blocks, an admin is never blocked, and an unknown user is not invented', async () => {
  const b = (await w.adminBody({ uid: BAD.uid, blocked: true })) as Record<string, unknown>
  for (const x of [{ uid: BAD.uid, blocked: true }, { ...b, stepUpToken: '' }, { ...b, idToken: w.idToken(BAD.uid, BAD.email) }]) assert.equal((await w.api('admin-set-user-blocked', x)).status, 403)
  assert.equal((await admin(true, 'admin-uid')).status, 400)
  assert.equal((await admin(true, 'nobody')).status, 404)
  assert.equal((await user()).blocked, undefined)
})
