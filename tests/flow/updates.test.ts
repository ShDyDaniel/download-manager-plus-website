// The panel's updates tab has a server file of its own (api/admin/draft-release.ts): who may
// look, who may publish, and that it asks for the same things as the rest of the panel.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
const w = await import('./world.ts')
const { db } = w
console.error = console.warn = () => {}
beforeEach(() => w.resetWorld())
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

const release = { version: '1.9.600', notes: '■ חדש', macUrl: 'https://x/a.pkg', winUrl: 'https://x/a.exe', macUrlBackup: '', winUrlBackup: '', draft: false }
const ask = async (action: string, body: object = {}, without: string[] = []) => {
  const all = (await w.adminBody({ action, ...body })) as Record<string, unknown>
  for (const k of without) delete all[k]
  return w.updates(all)
}
const live = async () => (await db.doc('appReleases/latest').get()).data()

test('signed in with both factors is enough to look, also where the old secret key is still kept', async () => {
  await db.doc('adminSecurity/config').set({ gateKeyHash: 'f'.repeat(64) })
  await db.doc('appReleases/latest').set({ ...release, version: '1.9.553' })
  const r = await ask('load', {}, ['stepUpToken'])
  assert.equal(r.status, 200, r.json.error)
  assert.equal(r.json.latest.version, '1.9.553')
  assert.equal((await ask('history', {}, ['stepUpToken'])).status, 200)
})
test('without the second factor: back to signing in, and nothing is told', async () => {
  for (const without of [['adminToken'], ['idToken']]) {
    const r = await ask('load', {}, without)
    assert.equal(r.status, 401)
    assert.deepEqual(Object.keys(r.json).sort(), ['error', 'ok'])
  }
})
test('somebody else, with everything but the right name', async () => {
  await w.makeUser('updates-other', 'updates-other@example.com')
  assert.equal((await ask('load', { idToken: w.idToken('updates-other', 'updates-other@example.com') })).status, 403)
  assert.equal((await ask('save-latest', { idToken: w.idToken('updates-other', 'updates-other@example.com'), release, publish: true })).status, 403)
  assert.equal(await live(), undefined)
})
test('no change without a fresh fingerprint', async () => {
  await db.doc('appReleases/latest').set({ ...release, version: '1.9.553' })
  await db.doc('appReleases/draft').set(release)
  for (const [action, body] of [['save', { release }], ['save-latest', { release, publish: true }], ['publish', {}], ['delete', {}], ['restore', { id: 'h_1_1.9.1' }]] as const) {
    assert.equal((await ask(action, body, ['stepUpToken'])).status, 403, action)
    const twelveHours = ((await w.adminBody({})) as Record<string, unknown>).adminToken
    assert.equal((await ask(action, { ...body, stepUpToken: twelveHours })).status, 403, action)
  }
  assert.equal((await live())!.version, '1.9.553')
  assert.ok((await db.doc('appReleases/draft').get()).exists)
})
test('with it, a version goes out, is what the app and the site are given, and is kept', async () => {
  assert.equal((await ask('save-latest', { release, publish: true })).status, 200)
  assert.equal((await live())!.draft, false)
  assert.equal((await w.api('get-latest-release')).json.release.version, '1.9.600')
  assert.equal((await ask('history')).json.items.length, 1)
})
