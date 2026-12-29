// The installers' way from the updates tab to GitHub (docs/app-release-upload.md): the real
// server file, with a pretend storage and a pretend GitHub. A file that gets through here gets to
// every user's computer, so most of this is about what must NOT get through.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
Object.assign(process.env, { R2_ACCOUNT_ID: 'a'.repeat(32), R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'media', GITHUB_RELEASES_TOKEN: 'gh-test' })
const w = await import('./world.ts')
const { S3Client } = await import('@aws-sdk/client-s3')
console.error = console.warn = () => {}

const REPO = 'ShDyDaniel/download-manager-plus-releases'
const PART = 32 * 1024 * 1024
/** what stands in the storage, whole, and what is still in pieces */
const whole = new Map<string, number>()
const pieces = new Map<string, { key: string; size: number }>()
/** hours since a thing was put there */
const ages = new Map<string, number>()
let orders: string[] = []
;(S3Client.prototype as any).send = async function (c: any) {
  const i = c.input
  const name = c.constructor.name.replace('Command', '')
  orders.push(name)
  assert.equal(i.Bucket, 'media')
  if (name === 'ListObjectsV2') {
    assert.equal(i.Prefix, 'release-staging/')
    return { Contents: [...whole].filter(([k]) => k.startsWith(i.Prefix)).map(([Key, Size]) => ({ Key, Size, LastModified: new Date(Date.now() - (ages.get(Key) || 0) * 3600_000) })) }
  }
  if (name === 'ListMultipartUploads') return { Uploads: [...pieces].map(([UploadId, p]) => ({ UploadId, Key: p.key, Initiated: new Date(Date.now() - (ages.get(p.key) || 0) * 3600_000) })) }
  assert.ok(i.Key.startsWith('release-staging/'), `touched ${i.Key}`)
  if (name === 'CreateMultipartUpload') {
    const UploadId = crypto.randomUUID()
    pieces.set(UploadId, { key: i.Key, size: 0 })
    return { UploadId }
  }
  if (name === 'CompleteMultipartUpload') {
    const p = pieces.get(i.UploadId)
    if (!p) throw Object.assign(new Error('gone'), { name: 'NoSuchUpload' })
    whole.set(p.key, p.size)
    pieces.delete(i.UploadId)
    return {}
  }
  if (name === 'HeadObject') {
    if (!whole.has(i.Key)) throw Object.assign(new Error('no'), { name: 'NotFound' })
    return { ContentLength: whole.get(i.Key) }
  }
  if (name === 'DeleteObject') return void whole.delete(i.Key), {}
  if (name === 'AbortMultipartUpload') return void pieces.delete(i.UploadId), {}
  throw new Error(name)
}
const gh = { says: '' as string | null, why: '', releases: new Map<string, any>(), runs: [] as any[], started: [] as any[], status: 0, down: false }
const before = globalThis.fetch
globalThis.fetch = (async (input: any, init: any) => {
  const url = new URL(String(input))
  if (url.hostname !== 'api.github.com') return before(input, init)
  if (gh.down) throw new TypeError('fetch failed')
  assert.equal(init.headers.Authorization, 'Bearer gh-test')
  const J = (s: number, o?: unknown) => new Response(o ? JSON.stringify(o) : null, { status: s })
  if (gh.status) return J(gh.status, { message: gh.why })
  const p = url.pathname.replace(`/repos/${REPO}`, '')
  if (p.startsWith('/releases/tags/')) return gh.releases.has(p.slice(15)) ? J(200, gh.releases.get(p.slice(15))) : J(404, {})
  if (p === '/actions/workflows/release.yml/dispatches' && init.method === 'POST') return gh.started.push(JSON.parse(init.body)), J(204)
  if (p === '/actions/runs/7/jobs') return J(200, { jobs: [{ id: 70 }] })
  if (p === '/check-runs/70/annotations') return gh.says === null ? J(403, {}) : J(200, [{ message: 'Process completed with exit code 1.' }, { message: gh.says }])
  if (p === '/actions/workflows/release.yml/runs') return J(200, { workflow_runs: gh.runs })
  return J(404, {})
}) as typeof fetch

beforeEach(async () => {
  await w.resetWorld()
  whole.clear(), pieces.clear(), ages.clear(), (orders = [])
  Object.assign(gh, { releases: new Map(), runs: [], started: [], status: 0, down: false })
})
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const MAC = { kind: 'mac', size: 2 * PART + 7, sha256: sha('mac') }
const WIN = { kind: 'win', size: PART, sha256: sha('win') }
const ask = async (action: string, body: object = {}, without: string[] = []) => {
  const all = (await w.adminBody({ action, ...body })) as Record<string, unknown>
  for (const k of without) delete all[k]
  return w.updates(all)
}
const start = (files: object[] = [MAC, WIN], version = '1.9.601') => ask('upload-start', { upload: { version, files } })
const arrive = () => pieces.forEach((p) => (p.size = p.key.endsWith('.pkg') ? MAC.size : WIN.size))
const etags = { mac: ['1', '2', '3'], win: ['1'] }
const files = (x: { mac?: string } = {}) => [
  { name: 'Frameline-1.9.601-arm64.pkg', size: MAC.size, state: 'uploaded', digest: `sha256:${x.mac ?? MAC.sha256}`, browser_download_url: `https://github.com/${REPO}/releases/download/1.9.601/Frameline-1.9.601-arm64.pkg` },
  { name: 'Frameline-1.9.601-x64.exe', size: WIN.size, state: 'uploaded', digest: `sha256:${WIN.sha256}`, browser_download_url: `https://github.com/${REPO}/releases/download/1.9.601/Frameline-1.9.601-x64.exe` },
]

test('from the browser to the storage to GitHub, and the links come back', async () => {
  const s = await start()
  assert.equal(s.status, 200, s.json.error)
  const { ticket } = s.json
  assert.equal(s.json.partBytes, PART)
  // Each piece has an address of its own, for exactly its length.
  for (const [kind, part] of [['mac', 1], ['mac', 3], ['win', 1]] as const) {
    const r = await ask('upload-part', { ticket, kind, part }, ['stepUpToken'])
    const u = new URL(r.json.url)
    assert.match(u.pathname, /release-staging\/1\.9\.601-[0-9a-f]{12}\/Frameline-1\.9\.601-(arm64\.pkg|x64\.exe)$/)
    assert.equal(u.searchParams.get('partNumber'), String(part))
    assert.match(u.searchParams.get('X-Amz-SignedHeaders')!, /content-length/)
  }
  arrive()
  assert.equal((await ask('upload-finish', { ticket, etags }, ['stepUpToken'])).status, 200)
  assert.equal(gh.started.length, 1)
  const { ref, inputs } = gh.started[0]
  assert.equal(ref, 'main')
  assert.equal(inputs.version, '1.9.601')
  const sent = JSON.parse(inputs.files)
  assert.deepEqual(sent.map((f: any) => [f.name, f.sha256]), [['Frameline-1.9.601-arm64.pkg', MAC.sha256], ['Frameline-1.9.601-x64.exe', WIN.sha256]])
  // What the workflow agrees to take (the same expression as in release.yml).
  const yml = (await import('node:fs')).readFileSync(new URL('../../docs/releases-repo/release.yml', import.meta.url), 'utf8')
  const re = new RegExp(/"\$url" =~ (\S+) \]\]/.exec(yml)![1])
  for (const f of sent) assert.match(f.url, re)

  assert.equal((await ask('upload-status', { ticket }, ['stepUpToken'])).json.state, 'waiting')
  gh.runs = [{ display_title: `Release 1.9.601 (${inputs.id})`, status: 'in_progress', conclusion: null, html_url: 'x' }]
  assert.equal((await ask('upload-status', { ticket })).json.state, 'working')
  assert.equal(whole.size, 2)
  gh.releases.set('1.9.601', { draft: false, assets: files() })
  const done = await ask('upload-status', { ticket })
  assert.equal(done.json.state, 'done')
  assert.deepEqual(done.json.links, { mac: files()[0].browser_download_url, win: files()[1].browser_download_url })
  assert.equal(whole.size, 0, 'nothing is left in the storage')
  // Nothing of this is out to the users.
  assert.equal((await w.db.doc('appReleases/latest').get()).exists, false)
})

test('starting asks for everything the panel asks for, and a fresh fingerprint', async () => {
  for (const [without, status] of [['adminToken', 401], ['idToken', 401], ['stepUpToken', 403]] as const)
    assert.equal((await ask('upload-start', { upload: { version: '1.9.601', files: [MAC] } }, [without])).status, status, without)
  await w.makeUser('up-other', 'up-other@example.com')
  assert.equal((await ask('upload-start', { idToken: w.idToken('up-other', 'up-other@example.com'), upload: { version: '1.9.601', files: [MAC] } })).status, 403)
  assert.deepEqual(orders, [])
  assert.equal(pieces.size, 0)
})

test('the later steps: only with a ticket this server gave, to this admin, and not an old one', async () => {
  const { ticket } = (await start()).json
  const [p, s] = ticket.split('.')
  const change = (x: object) => Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), ...x })).toString('base64url')
  const sign = (q: string, name = 'release-upload.') => `${q}.${crypto.createHmac('sha256', process.env.RENEW_TOKEN_SECRET!).update(name + q).digest('base64url')}`
  const bad: Record<string, unknown> = {
    none: undefined, empty: '', words: 'a.b', object: { a: 1 }, 'no signature': p, 'another version': `${change({ version: '9.9.9' })}.${s}`,
    'signed for something else': sign(p, ''), 'somebody else': sign(change({ email: 'x@example.com' })), old: sign(change({ exp: Date.now() - 1 })), 'another use': sign(change({ use: 'admin' })),
  }
  orders = []
  for (const [why, t] of Object.entries(bad))
    for (const action of ['upload-part', 'upload-finish', 'upload-status', 'upload-cancel'])
      assert.equal((await ask(action, { ticket: t, kind: 'mac', part: 1, etags })).status, 403, `${why}: ${action}`)
  for (const action of ['upload-part', 'upload-finish', 'upload-status', 'upload-cancel']) {
    assert.equal((await ask(action, { ticket }, ['adminToken'])).status, 401)
    assert.equal((await ask(action, { ticket }, ['idToken'])).status, 401)
  }
  assert.deepEqual(orders, [])
  assert.equal(gh.started.length, 0)
  // And the ticket opens nothing else in the panel.
  assert.equal((await ask('publish', { ticket, stepUpToken: ticket })).status, 403)
})

test('what is not a version or not an installer does not start', async () => {
  for (const v of ['', '1.9', 'v1.9.601', '1.9.601-beta', '1.9.601/../../x', '1.9.601\n', '$(id)', '1.9.60000'])
    assert.equal((await start([MAC], v)).status, v === '1.9.601\n' ? 200 : 400, JSON.stringify(v))
  pieces.clear()
  const nots: object[][] = [[], [MAC, MAC], [MAC, WIN, WIN], [{ ...MAC, kind: 'linux' }], [{ ...MAC, kind: '__proto__' }], [{ ...MAC, size: 5 }], [{ ...MAC, size: 2 ** 31 }], [{ ...MAC, size: '99999999' }], [{ ...MAC, sha256: 'x' }], [{ ...MAC, sha256: undefined }]]
  for (const f of nots) assert.equal((await start(f)).status, 400, JSON.stringify(f))
  assert.equal(pieces.size, 0)
})

test('a version that is already at GitHub is never written over', async () => {
  for (const assets of [files({ mac: sha('other') }), [files()[0]], [], files().map((f) => ({ ...f, digest: null }))]) {
    gh.releases.set('1.9.601', { draft: false, assets })
    const r = await start()
    assert.equal(r.status, 409)
    assert.match(r.json.error, /כבר קיימת/)
    assert.equal(r.json.links, undefined)
  }
  assert.deepEqual(orders, [])
})

test('the very same files are already there: only the links are given, and nothing is sent', async () => {
  gh.releases.set('1.9.601', { draft: false, assets: files() })
  const r = await start()
  assert.equal(r.status, 200)
  assert.deepEqual(Object.keys(r.json.links), ['mac', 'win'])
  assert.equal(r.json.ticket, undefined)
  assert.deepEqual(orders.filter((o) => !o.startsWith('List')), [])
  assert.deepEqual(Object.keys((await start([WIN])).json.links), ['win'])
})

test('a file that did not arrive whole does not go on', async () => {
  const { ticket } = (await start()).json
  for (const e of [undefined, {}, { mac: ['1', '2'], win: ['1'] }, { mac: ['1', '', '3'], win: ['1'] }, { mac: 'abc', win: ['1'] }])
    assert.equal((await ask('upload-finish', { ticket, etags: e })).status, 400)
  arrive()
  pieces.forEach((p) => p.key.endsWith('.exe') && (p.size -= 1))
  assert.equal((await ask('upload-finish', { ticket, etags })).status, 400)
  assert.equal(gh.started.length, 0)
  for (const [kind, part] of [['mac', 0], ['mac', 4], ['win', 2], ['mac', 1.5], ['other', 1]] as const)
    assert.equal((await ask('upload-part', { ticket, kind, part })).status, 400)
})

test('asked twice, after an answer that got lost: the same files, no error', async () => {
  const { ticket } = (await start()).json
  arrive()
  assert.equal((await ask('upload-finish', { ticket, etags })).status, 200)
  assert.equal((await ask('upload-finish', { ticket, etags })).status, 200)
})

test('other files under this version are not called done', async () => {
  const { ticket } = (await start()).json
  arrive()
  await ask('upload-finish', { ticket, etags })
  gh.releases.set('1.9.601', { draft: false, assets: files({ mac: sha('something else') }) })
  const r = await ask('upload-status', { ticket })
  assert.equal(r.json.state, 'failed')
  assert.equal(r.json.links, undefined)
  gh.releases.set('1.9.601', { draft: false, assets: [files()[0]] })
  assert.equal((await ask('upload-status', { ticket })).json.state, 'waiting')
  gh.releases.set('1.9.601', { draft: false, assets: files().map((f) => ({ ...f, browser_download_url: f.browser_download_url.replace('github.com', 'evil.example') })) })
  assert.notEqual((await ask('upload-status', { ticket })).json.state, 'done')
})

test('a move that failed says so with its page, and can be started again without uploading', async () => {
  const { ticket } = (await start()).json
  arrive()
  await ask('upload-finish', { ticket, etags })
  const t = `Release 1.9.601 (${gh.started[0].inputs.id})`
  gh.runs = [{ display_title: 'Release 1.9.601 (000000000000)', status: 'completed', conclusion: 'success' }, { id: 7, display_title: t, status: 'completed', conclusion: 'failure', html_url: 'https://github.com/run/1' }]
  for (const [says, why] of [['DRAFT: an unfinished draft of this version is already here', /טיוטה ישנה של גרסה 1\.9\.601/], ['PUBLISHED: this version is already here', /כבר קיימת/], ['x did not arrive', /מהאחסון/], ['something new', /^$/], [null, /^$/]] as const) {
    gh.says = says
    assert.match((await ask('upload-status', { ticket })).json.why, why)
  }
  const r = await ask('upload-status', { ticket })
  assert.deepEqual([r.json.state, r.json.run], ['failed', 'https://github.com/run/1'])
  assert.equal(whole.size, 2, 'the files stay for another try')
  assert.equal((await ask('upload-finish', { ticket })).status, 200)
  gh.runs.unshift({ display_title: t, status: 'queued', conclusion: null })
  assert.equal((await ask('upload-status', { ticket })).json.state, 'working')
})

test('a wrong key, no key and a GitHub that is down: said in Hebrew, and the key is never told', async () => {
  // 4xx: the page does not try again by itself, there is something to do first.
  for (const [set, status, say] of [[{ status: 401 }, 424, /תוקף/], [{ status: 403, why: 'Resource not accessible by personal access token' }, 424, /המאגר הזה מסומן/], [{ status: 403, why: 'Actions are disabled' }, 424, /הסיבה שהוא נתן: Actions are disabled/], [{ status: 403, why: '' }, 424, /סירב לבקשה$/], [{ status: 429 }, 502, /עמוס/], [{ status: 500 }, 502, /שגיאה 500/], [{ down: true }, 502, /לא עונה/]] as const) {
    Object.assign(gh, { status: 0, down: false }, set)
    const r = await start()
    assert.equal(r.status, status)
    assert.match(r.json.error, say)
    assert.doesNotMatch(JSON.stringify(r.json), /gh-test/)
  }
  Object.assign(gh, { status: 0, down: false })
  delete process.env.GITHUB_RELEASES_TOKEN
  const r = await start()
  process.env.GITHUB_RELEASES_TOKEN = 'gh-test'
  assert.equal(r.status, 400)
  assert.match(r.json.error, /GITHUB_RELEASES_TOKEN/)
  assert.equal(pieces.size, 0)
})

test('what stayed behind goes when the tab is opened, and nothing that is still needed', async () => {
  const G = 526_280_973
  const put = (key: string, hours = 0) => (whole.set(key, G), ages.set(key, hours))
  put('release-staging/1.9.600-aaaaaaaaaaaa/Frameline-1.9.600-arm64.pkg', 1) // already at GitHub
  put('release-staging/1.9.600-bbbbbbbbbbbb/Frameline-1.9.600-x64.exe')
  put('release-staging/1.9.601-cccccccccccc/Frameline-1.9.601-x64.exe', 1) // on its way
  put('release-staging/1.9.602-dddddddddddd/Frameline-1.9.602-x64.exe', 7) // no ticket can use it
  put('release-staging/readme.txt', 99)
  put('uid/videos/film.mp4', 999)
  pieces.set('old', { key: 'release-staging/1.9.603-e/x', size: 0 }), ages.set('release-staging/1.9.603-e/x', 7)
  pieces.set('new', { key: 'release-staging/1.9.604-f/x', size: 0 })
  gh.releases.set('1.9.600', { draft: false, assets: [] })
  // GitHub does not answer: what may still be on its way is left alone, and the tab opens.
  gh.down = true
  const down = await ask('load', {}, ['stepUpToken'])
  assert.deepEqual([down.status, down.json.staging], [200, null])
  assert.ok(whole.has('release-staging/1.9.600-aaaaaaaaaaaa/Frameline-1.9.600-arm64.pkg'))
  gh.down = false
  const r = await ask('load', {}, ['stepUpToken'])
  assert.deepEqual(r.json.staging, { cleared: 3 * G, left: 2 * G })
  assert.deepEqual([...whole.keys()].sort(), ['release-staging/1.9.601-cccccccccccc/Frameline-1.9.601-x64.exe', 'release-staging/readme.txt', 'uid/videos/film.mp4'])
  assert.deepEqual([...pieces.keys()], ['new'])
  assert.deepEqual((await ask('load')).json.staging, { cleared: 0, left: 2 * G })
})

test('a second upload of the same version takes the leftovers of the first with it', async () => {
  const first = (await start()).json.ticket
  arrive()
  await ask('upload-finish', { ticket: first, etags })
  const second = (await start()).json.ticket
  arrive()
  await ask('upload-finish', { ticket: second, etags })
  assert.equal(whole.size, 4)
  gh.releases.set('1.9.601', { draft: false, assets: files() })
  assert.equal((await ask('upload-status', { ticket: second })).json.state, 'done')
  assert.equal(whole.size, 0)
})

test('cancelled: nothing stays in the storage', async () => {
  const { ticket } = (await start()).json
  assert.equal((await ask('upload-cancel', { ticket }, ['stepUpToken'])).status, 200)
  assert.equal(pieces.size + whole.size, 0)
})
