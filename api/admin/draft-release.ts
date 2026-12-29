import crypto from 'crypto'
import type { VercelRequest, VercelResponse } from '@vercel/node'
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  ListMultipartUploadsCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { initializeApp, cert, getApps, type App } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore } from 'firebase-admin/firestore'

/**
 * Admin-only draft-release workspace. Replaces direct Firestore
 * client access to `appReleases/draft`.
 *
 * Why it matters: the draft contains unreleased changelog text,
 * download URLs for not-yet-public builds, and the `mandatory`
 * flag (which forces every user to update). Letting an attacker
 * read the draft means they learn about upcoming security fixes
 * before the fix is rolled out — a textbook one-day exploit
 * window. Letting an attacker WRITE the draft means they can
 * publish a malicious "1.6.6" update with whatever download URL
 * they want; once a real admin clicks "Publish", every user's
 * auto-updater fetches that URL.
 *
 * Single endpoint with action dispatch, because the Vercel Hobby
 * plan caps us at 12 functions and the draft endpoints share so
 * much setup (Firebase init + admin gate) that splitting them is
 * a waste of slots.
 *
 * All requests are POST with body:
 *   { idToken, action: 'load' | 'save' | 'delete' | 'publish',
 *     release?: ReleaseDoc }
 *
 * Required env vars:
 *   FIREBASE_SERVICE_ACCOUNT — for Admin SDK
 *   ADMIN_EMAILS (optional)  — comma-separated allowlist; if a
 *     caller's email isn't on it, we fall back to checking
 *     `users/{uid}.role === 'admin'`. Set both for defence in depth.
 */

export const config = { maxDuration: 30 }

const RELEASE_LATEST = 'latest'
const RELEASE_DRAFT = 'draft'
/**
 * מזהה של רשומת-היסטוריה. כל פרסום נשמר כמסמך נפרד באותו אוסף, ולכן
 * הוא נכנס לגיבוי הקיים בלי שינוי — ראה BACKUP_COLLECTIONS.
 *
 * הקידומת מבדילה בין רשומות-היסטוריה לבין שני המסמכים החיים
 * (`latest`, `draft`), וקוד שקורא אותם לפי מזהה אינו מושפע.
 */
const HISTORY_PREFIX = 'h_'

/** מזהה ייחודי ומיון-לפי-זמן: h_<חותמת>_<גרסה>. */
function historyId(version: string, at: string): string {
  const stamp = at.replace(/[^0-9]/g, '').slice(0, 14)
  const v = version.replace(/[^\w.]/g, '').slice(0, 20) || 'x'
  return `${HISTORY_PREFIX}${stamp}_${v}`
}

interface ReleaseDoc {
  version: string
  notes: string
  macUrl: string
  winUrl: string
  macUrlBackup: string
  winUrlBackup: string
  draft: boolean
  publishedAt?: string
  mandatory?: boolean
  mandatoryExemptVersions?: string[]
}

let firebaseApp: App | null = null

function getFirebase(): App {
  if (firebaseApp) return firebaseApp
  const existing = getApps()[0]
  if (existing) {
    firebaseApp = existing
    return firebaseApp
  }
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT env var not set')
  firebaseApp = initializeApp({ credential: cert(JSON.parse(raw)) })
  return firebaseApp
}

function adminEmailsFromEnv(): string[] {
  const raw = process.env.ADMIN_EMAILS || ''
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

/* ── Admin token (2FA) verification ──────────────────
 *
 * This endpoint lives in its OWN file (separate from api/paypal.ts,
 * which owns signAdminToken / verifyAdmin2FA), so we re-implement the
 * exact same crypto here. It MUST stay byte-for-byte compatible with
 * paypal.ts:
 *   - tokenSecret()  → process.env.RENEW_TOKEN_SECRET as UTF-8
 *   - adminToken     → HS256 JWT, use:'admin', 12h, signed with that
 * If you change the token format in paypal.ts, change it here too.
 */

function tokenSecret(): Buffer {
  const s = process.env.RENEW_TOKEN_SECRET
  if (!s) throw new Error('RENEW_TOKEN_SECRET env var not set')
  return Buffer.from(s, 'utf8')
}

function b64urlDecode(s: string): Buffer {
  const padded = s
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(s.length + ((4 - (s.length % 4)) % 4), '=')
  return Buffer.from(padded, 'base64')
}

interface AdminTokenClaims {
  email: string
  use: 'admin' | 'admin-stepup'
  iat: number
  exp: number
}

/** Verify an HMAC admin token of a given `use`. Mirrors paypal.ts. */
function verifyTokenOfUse(
  token: string,
  use: 'admin' | 'admin-stepup',
): AdminTokenClaims | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [h, p, s] = parts
    const expected = crypto
      .createHmac('sha256', tokenSecret())
      .update(`${h}.${p}`)
      .digest()
    const actual = b64urlDecode(s)
    if (expected.length !== actual.length) return null
    if (!crypto.timingSafeEqual(expected, actual)) return null
    const claims = JSON.parse(
      b64urlDecode(p).toString('utf8'),
    ) as AdminTokenClaims
    if (claims.use !== use) return null
    const allow = adminEmailsFromEnv()
    if (!claims.email || !allow.includes(claims.email.toLowerCase())) {
      return null
    }
    const now = Math.floor(Date.now() / 1000)
    if (!claims.exp || claims.exp < now) return null
    return claims
  } catch {
    return null
  }
}

function verifyAdminToken(token: string): AdminTokenClaims | null {
  return verifyTokenOfUse(token, 'admin')
}

function verifyStepUpToken(token: string): AdminTokenClaims | null {
  return verifyTokenOfUse(token, 'admin-stepup')
}

/**
 * Full admin gate — mirrors verifyAdmin2FA() in api/paypal.ts. Both are
 * required, for the same admin:
 *   1. idToken       — a live Firebase admin session
 *   2. adminToken    — the 12h HMAC token minted only by passing the
 *                      email code OR a passkey assertion
 * Every change also needs a step-up token (see the handler). The secret
 * access key that used to stand before these was removed from the whole
 * panel on 2026-07-15; this file was missed, and on the panel's new
 * address, where no browser keeps the key, the tab sent its owner back to
 * signing in without end. 401 = sign in again; 403 = it would not help.
 */
async function verifyAdmin(body: {
  idToken?: string
  adminToken?: string
}): Promise<
  | { ok: true; uid: string; email: string }
  | { ok: false; status: number; error: string }
> {
  // 1) Live Firebase admin session.
  const app = getFirebase()
  const auth = getAuth(app)
  let decoded
  try {
    decoded = await auth.verifyIdToken((body.idToken || '').trim())
  } catch {
    return { ok: false, status: 401, error: 'אימות נכשל. התחברו מחדש' }
  }
  const email = (decoded.email || '').toLowerCase().trim()
  const uid = decoded.uid
  const allow = adminEmailsFromEnv()
  // Hard ADMIN_EMAILS allowlist ONLY — sourced from Vercel env vars,
  // never from a client-writable Firestore field, so there's no
  // self-promotion ("role:'admin'") vulnerability to worry about.
  if (!email || !allow.includes(email)) {
    return { ok: false, status: 403, error: 'אין הרשאת אדמין' }
  }
  // 2) The 2FA admin token — proves a real second factor was passed
  //    recently, and binds the action to the same admin email.
  const claims = verifyAdminToken((body.adminToken || '').trim())
  if (!claims || claims.email.toLowerCase() !== email) {
    return { ok: false, status: 401, error: 'נדרש אימות דו-שלבי מחדש' }
  }
  return { ok: true, uid, email }
}

/** Normalize a posted ReleaseDoc — drop unknown fields, drop
 *  undefined ones (Firestore rejects undefined), and force the
 *  `draft` flag. We never trust the client to set publishedAt on
 *  a draft — only `publish` action stamps it. */
function cleanDraft(input: unknown): ReleaseDoc {
  const r = (input as Partial<ReleaseDoc>) || {}
  const out: ReleaseDoc = {
    version: String(r.version || ''),
    notes: String(r.notes || ''),
    macUrl: String(r.macUrl || ''),
    winUrl: String(r.winUrl || ''),
    macUrlBackup: String(r.macUrlBackup || ''),
    winUrlBackup: String(r.winUrlBackup || ''),
    draft: true,
    mandatory: r.mandatory === true,
    mandatoryExemptVersions: Array.isArray(r.mandatoryExemptVersions)
      ? r.mandatoryExemptVersions.filter((v) => typeof v === 'string')
      : [],
  }
  // Keep publishedAt only if it was already there (e.g. editing a
  // previously-published draft snapshot). Don't invent one here.
  if (typeof r.publishedAt === 'string') out.publishedAt = r.publishedAt
  return out
}

/**
 * שומר עותק של גרסה שפורסמה. נכשל בשקט *בכוונה*: אם הארכוב נכשל
 * אין סיבה להפיל את הפרסום עצמו — הגרסה החיה חשובה יותר מהעותק.
 */
async function archive(
  db: FirebaseFirestore.Firestore,
  release: ReleaseDoc,
  by: string,
  restoredFrom?: string,
): Promise<void> {
  try {
    const at = release.publishedAt || new Date().toISOString()
    await db
      .collection('appReleases')
      .doc(historyId(release.version, at))
      .set({ ...release, archivedAt: at, archivedBy: by, restoredFrom: restoredFrom || null })
  } catch (e) {
    console.error('archive release failed', e)
  }
}

/* ── Uploading the installers (docs/app-release-upload.md) ──────────
 *
 *  GitHub takes no file from a browser, and half a gigabyte must not pass
 *  through this server. So the browser puts the files in our storage, and a
 *  workflow in the releases repository (docs/releases-repo/release.yml) takes
 *  them from there and opens the release. Here only small orders pass.
 *
 *  A file put there reaches every user's computer, so:
 *   - starting needs a fresh fingerprint, like every other change;
 *   - the start gives a ticket, signed here, that names the version, the files
 *     and their SHA-256 as the browser counted them. Everything after it works
 *     only on what the ticket names, so an upload longer than the fingerprint
 *     needs no second one, and nothing else can be slipped in on the way;
 *   - the workflow counts the SHA-256 again, and never touches a version that
 *     already exists;
 *   - the server's key (GITHUB_RELEASES_TOKEN) can only start that workflow.
 *  Users get nothing until the version is published from this tab.
 */
const RELEASES_REPO = 'ShDyDaniel/download-manager-plus-releases'
const RELEASE_WORKFLOW = 'release.yml'
const STAGING = 'release-staging/'
const PART_BYTES = 32 * 1024 * 1024
const TICKET_HOURS = 6
const FILE_NAMES = {
  mac: (v: string) => `Frameline-${v}-arm64.pkg`,
  win: (v: string) => `Frameline-${v}-x64.exe`,
}
type Kind = keyof typeof FILE_NAMES
interface TicketFile {
  kind: Kind
  name: string
  key: string
  uploadId: string
  size: number
  sha256: string
}
interface Ticket {
  use: 'release-upload'
  email: string
  id: string
  version: string
  files: TicketFile[]
  exp: number
}
/** Something the operator can act on: said on the page as it is. */
class Said extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const mac256 = (data: string) =>
  crypto.createHmac('sha256', tokenSecret()).update(data).digest('base64url')

function signTicket(t: Ticket): string {
  const p = Buffer.from(JSON.stringify(t)).toString('base64url')
  return `${p}.${mac256(`release-upload.${p}`)}`
}

function readTicket(raw: unknown, email: string): Ticket {
  const [p, s] = String(raw || '').split('.')
  const good = Buffer.from(mac256(`release-upload.${p}`))
  const got = Buffer.from(s || '')
  if (!p || good.length !== got.length || !crypto.timingSafeEqual(good, got)) {
    throw new Said(403, 'ההעלאה הזאת לא מוכרת. התחילו אותה מחדש')
  }
  const t = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Ticket
  if (t.use !== 'release-upload' || t.email !== email || t.exp < Date.now()) {
    throw new Said(403, 'עבר יותר מדי זמן מאז שההעלאה התחילה. התחילו אותה מחדש')
  }
  return t
}

const bucket = () => (process.env.R2_BUCKET || '').trim()
let _r2: S3Client | null = null
function r2(): S3Client {
  if (_r2) return _r2
  const accountId = process.env.R2_ACCOUNT_ID
  const accessKeyId = process.env.R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket()) {
    throw new Said(500, 'האחסון לא מוגדר בשרת')
  }
  _r2 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    // See getR2 in api/revisions.ts: anything else breaks signed addresses.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  return _r2
}

async function github(path: string, init: { method?: string; body?: object } = {}): Promise<Response> {
  const token = (process.env.GITHUB_RELEASES_TOKEN || '').trim()
  if (!token) throw new Said(400, 'עוד לא הוגדר בשרת מפתח של גיטהאב (GITHUB_RELEASES_TOKEN)')
  const r = await fetch(`https://api.github.com/repos/${RELEASES_REPO}${path}`, {
    method: init.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'frameline-site',
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null)
  if (!r) throw new Said(502, 'גיטהאב לא עונה כרגע. נסו שוב בעוד רגע')
  // 424: asking again does not help, somebody has to do something about the key.
  if (r.status === 401) throw new Said(424, 'גיטהאב לא מקבל את המפתח שבשרת. כנראה שהתוקף שלו נגמר')
  if (r.status === 429) throw new Said(502, 'גיטהאב עמוס כרגע. נסו שוב בעוד רגע')
  if (r.status === 403) {
    // Its own words tell a missing permission from a wrong repository or a limit.
    const why = String(((await r.json().catch(() => null)) as { message?: string } | null)?.message || '').slice(0, 200)
    console.warn('github refused', init.method || 'GET', path, why, r.headers.get('x-accepted-github-permissions') || '')
    throw new Said(
      424,
      /not accessible by personal access token/i.test(why)
        ? `המפתח שבשרת לא מורשה למאגר ${RELEASES_REPO.split('/')[1]}. בדקו במפתח שני דברים: שהמאגר הזה מסומן ב־Repository access, ושב־Actions כתוב Read and write`
        : `גיטהאב סירב לבקשה${why ? `. הסיבה שהוא נתן: ${why}` : ''}`,
    )
  }
  return r
}

interface GhRelease {
  draft?: boolean
  assets?: Array<{ name: string; size: number; state: string; digest?: string | null; browser_download_url: string }>
}
async function releaseOf(version: string): Promise<GhRelease | null> {
  const r = await github(`/releases/tags/${version}`)
  if (r.status === 404) return null
  if (!r.ok) throw new Said(502, `גיטהאב ענה בשגיאה ${r.status}`)
  return (await r.json()) as GhRelease
}

/** The public addresses of these files in this release, or nothing unless every one of them is
 *  there, byte for byte. */
function linksTo(release: GhRelease, files: Array<Pick<TicketFile, 'kind' | 'name' | 'size' | 'sha256'>>): Partial<Record<Kind, string>> | null {
  if (release.draft) return null
  const links: Partial<Record<Kind, string>> = {}
  for (const f of files) {
    const a = release.assets?.find((x) => x.name === f.name)
    if (a?.state !== 'uploaded' || a.size !== f.size || a.digest !== `sha256:${f.sha256}`) return null
    if (!a.browser_download_url.startsWith(`https://github.com/${RELEASES_REPO}/releases/download/`)) return null
    links[f.kind] = a.browser_download_url
  }
  return links
}

async function forget(t: Ticket): Promise<void> {
  await Promise.all(
    t.files.map((f) =>
      r2().send(new DeleteObjectCommand({ Bucket: bucket(), Key: f.key })).catch(() => undefined),
    ),
  )
}

/** Installers that stayed behind in our storage: of a version that already stands at GitHub, or
 *  older than any ticket that could still use them. One that is on its way is neither. Called when
 *  an upload is done and whenever the tab is opened. Returns the bytes it freed and the bytes
 *  that are still there. */
async function clearStaging(): Promise<{ cleared: number; left: number }> {
  const old = (at?: Date) => !!at && Date.now() - new Date(at).getTime() > TICKET_HOURS * 3600_000
  const [files, parts] = await Promise.all([
    r2().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: STAGING })),
    r2().send(new ListMultipartUploadsCommand({ Bucket: bucket(), Prefix: STAGING })),
  ])
  for (const p of parts.Uploads || []) {
    if (p.Key?.startsWith(STAGING) && old(p.Initiated)) {
      await r2().send(new AbortMultipartUploadCommand({ Bucket: bucket(), Key: p.Key, UploadId: p.UploadId }))
    }
  }
  const out = new Map<string, boolean>()
  let cleared = 0
  let left = 0
  for (const f of files.Contents || []) {
    const version = /^release-staging\/(\d+\.\d+\.\d+)-/.exec(f.Key || '')?.[1]
    if (version && !old(f.LastModified) && !out.has(version)) out.set(version, !!(await releaseOf(version)))
    if (!version || !(old(f.LastModified) || out.get(version))) {
      left += f.Size || 0
      continue
    }
    await r2().send(new DeleteObjectCommand({ Bucket: bucket(), Key: f.Key! }))
    cleared += f.Size || 0
  }
  return { cleared, left }
}
/** Never in the way of what was asked for: it is tried again the next time. Null: not known. */
const tidy = () =>
  Promise.race([
    clearStaging().catch((e) => (console.warn('clearing the installers failed', e), null)),
    new Promise<null>((r) => setTimeout(() => r(null), 8000)),
  ])

async function uploadStart(input: unknown, email: string) {
  const u = (input || {}) as { version?: string; files?: Array<{ kind?: string; size?: number; sha256?: string }> }
  const version = String(u.version || '').trim()
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(version)) {
    throw new Said(400, 'מספר גרסה צריך להיראות כך: 1.9.600')
  }
  const files = Array.isArray(u.files) ? u.files : []
  const kinds = files.map((f) => f.kind)
  if (!files.length || files.length > 2 || new Set(kinds).size !== kinds.length || !kinds.every((k) => k === 'mac' || k === 'win')) {
    throw new Said(400, 'צריך לבחור קובץ למק, קובץ לווינדוס או את שניהם')
  }
  for (const f of files) {
    // GitHub's own limit is 2 GB; an installer under 20 MB is not one of ours.
    if (!Number.isInteger(f.size) || f.size! < 20e6 || f.size! >= 2 ** 31) throw new Said(400, 'הגודל של הקובץ לא מתאים לקובץ התקנה')
    if (!/^[0-9a-f]{64}$/.test(String(f.sha256))) throw new Said(400, 'הקובץ לא נקרא עד הסוף. בחרו אותו שוב')
  }
  const there = await releaseOf(version)
  if (there) {
    // These very files, put there by hand or before the page was closed: only the links are missing.
    const links = linksTo(there, files.map((f) => ({ kind: f.kind as Kind, name: FILE_NAMES[f.kind as Kind](version), size: f.size!, sha256: f.sha256! })))
    if (links) {
      await tidy()
      return { links }
    }
    throw new Said(409, `גרסה ${version} כבר קיימת בגיטהאב, עם קבצים אחרים. צריך מספר גרסה חדש`)
  }

  const id = crypto.randomBytes(6).toString('hex')
  const made: TicketFile[] = []
  for (const f of files) {
    const kind = f.kind as Kind
    const name = FILE_NAMES[kind](version)
    const key = `${STAGING}${version}-${id}/${name}`
    const out = await r2().send(
      new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: 'application/octet-stream' }),
    )
    made.push({ kind, name, key, uploadId: String(out.UploadId), size: f.size!, sha256: f.sha256! })
  }
  const ticket = signTicket({ use: 'release-upload', email, id, version, files: made, exp: Date.now() + TICKET_HOURS * 3600_000 })
  return { ticket, partBytes: PART_BYTES }
}

/** Where the browser puts one piece of one file, and how long it must be. */
async function uploadPart(t: Ticket, kind: unknown, part: unknown) {
  const f = t.files.find((x) => x.kind === kind)
  const n = Number(part)
  const parts = f ? Math.ceil(f.size / PART_BYTES) : 0
  if (!f || !Number.isInteger(n) || n < 1 || n > parts) throw new Said(400, 'חלק לא חוקי')
  const url = await getSignedUrl(
    r2(),
    new UploadPartCommand({
      Bucket: bucket(),
      Key: f.key,
      UploadId: f.uploadId,
      PartNumber: n,
      ContentLength: n < parts ? PART_BYTES : f.size - (parts - 1) * PART_BYTES,
    }),
    { expiresIn: 3600 },
  )
  return { url }
}

/** The files are whole in the storage: GitHub is told to come and take them. */
async function uploadFinish(t: Ticket, given: unknown) {
  const etags = (given || {}) as Partial<Record<Kind, string[]>>
  for (const f of t.files) {
    const size = () =>
      r2().send(new HeadObjectCommand({ Bucket: bucket(), Key: f.key })).then((h) => h.ContentLength || 0, () => 0)
    // Asked again after an answer that got lost: it is already whole.
    if ((await size()) === f.size) continue
    const list = Array.isArray(etags[f.kind]) ? etags[f.kind]! : []
    if (list.length !== Math.ceil(f.size / PART_BYTES) || !list.every((e) => typeof e === 'string' && e)) {
      throw new Said(400, 'ההעלאה לא הושלמה. נסו שוב')
    }
    await r2().send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket(),
        Key: f.key,
        UploadId: f.uploadId,
        MultipartUpload: { Parts: list.map((ETag, i) => ({ ETag, PartNumber: i + 1 })) },
      }),
    )
    if ((await size()) !== f.size) throw new Said(400, 'הקובץ לא הגיע שלם לאחסון. נסו שוב')
  }
  const files = await Promise.all(
    t.files.map(async (f) => ({
      name: f.name,
      sha256: f.sha256,
      url: await getSignedUrl(r2(), new GetObjectCommand({ Bucket: bucket(), Key: f.key }), { expiresIn: 2 * 3600 }),
    })),
  )
  const r = await github(`/actions/workflows/${RELEASE_WORKFLOW}/dispatches`, {
    method: 'POST',
    body: { ref: 'main', inputs: { id: t.id, version: t.version, files: JSON.stringify(files) } },
  })
  if (!r.ok) throw new Said(r.status === 404 ? 424 : 502, r.status === 404 ? 'ההעברה לא נמצאה בגיטהאב. בדקו שלמפתח שבשרת יש גישה למאגר הגרסאות' : `גיטהאב לא התחיל את ההעברה (${r.status})`)
  return {}
}

/** What the workflow said when it stopped (its `stop`), for the panel. Nothing when it can't be read. */
async function whyFailed(run: number, version: string): Promise<string> {
  try {
    const jobs = (await (await github(`/actions/runs/${run}/jobs`)).json()) as { jobs?: Array<{ id: number }> }
    const notes = (await (await github(`/check-runs/${jobs.jobs?.[0]?.id}/annotations`)).json()) as Array<{ message?: string }>
    const said = notes.map((n) => n.message || '').join(' ')
    if (/DRAFT:/.test(said)) return `יש שם כבר טיוטה ישנה של גרסה ${version}. מחקו אותה בגיטהאב, בדף Releases, ונסו שוב`
    if (/PUBLISHED:/.test(said)) return `גרסה ${version} כבר קיימת שם, עם קבצים אחרים. צריך מספר גרסה חדש`
    if (/did not arrive/.test(said)) return 'הוא לא הצליח להוריד את הקבצים מהאחסון שלנו. נסו שוב'
    if (/not a SHA|FAILED|checksum/i.test(said)) return 'הקבצים לא הגיעו אליו שלמים. נסו שוב'
  } catch {
    /* the link to the run is still there */
  }
  return ''
}

/** Done only when the very files of the ticket stand in a public release. */
async function uploadStatus(t: Ticket): Promise<{ state: 'waiting' | 'working' | 'done' | 'failed'; links?: Partial<Record<Kind, string>>; run?: string; why?: string }> {
  const release = await releaseOf(t.version)
  if (release && !release.draft) {
    const links = linksTo(release, t.files)
    if (links) {
      await forget(t)
      await tidy()
      return { state: 'done', links }
    }
    // Somebody else's files under this version. No digest yet is not that.
    if (t.files.some((f) => release.assets?.some((x) => x.name === f.name && x.digest && x.digest !== `sha256:${f.sha256}`))) {
      return { state: 'failed' }
    }
  }
  const r = await github(`/actions/workflows/${RELEASE_WORKFLOW}/runs?event=workflow_dispatch&per_page=20`)
  if (!r.ok) throw new Said(502, `גיטהאב ענה בשגיאה ${r.status}`)
  const runs = ((await r.json()) as { workflow_runs?: Array<{ id: number; display_title: string; status: string; conclusion: string | null; html_url: string }> }).workflow_runs || []
  // The newest first: one that was started again counts, and not the one before it.
  const run = runs.find((x) => x.display_title.includes(`(${t.id})`))
  if (run && run.status === 'completed' && run.conclusion !== 'success') return { state: 'failed', run: run.html_url, why: await whyFailed(run.id, t.version) }
  // Not there yet: GitHub writes a run down a few seconds after it was asked for.
  return { state: run ? 'working' : 'waiting' }
}

async function uploadCancel(t: Ticket) {
  await Promise.all(
    t.files.map((f) =>
      r2()
        .send(new AbortMultipartUploadCommand({ Bucket: bucket(), Key: f.key, UploadId: f.uploadId }))
        .catch(() => undefined),
    ),
  )
  await forget(t)
  return {}
}

const UPLOAD_ACTIONS = ['upload-start', 'upload-part', 'upload-finish', 'upload-status', 'upload-cancel'] as const

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  const body = req.body as {
    idToken?: string
    adminToken?: string
    stepUpToken?: string
    action?:
      | 'load'
      | 'save'
      | 'delete'
      | 'publish'
      | 'save-latest'
      | 'history'
      | 'restore'
      | (typeof UPLOAD_ACTIONS)[number]
    /** ל-upload-start: מספר הגרסה והקבצים. */
    upload?: unknown
    /** לשאר פעולות ההעלאה: מה שהתחלה מאושרת החזירה. */
    ticket?: string
    kind?: string
    part?: number
    etags?: unknown
    release?: unknown
    publish?: boolean
    /** ל-restore: מזהה רשומת-ההיסטוריה. */
    id?: string
  }
  const action = body.action
  if (
    !action ||
    ![
      'load',
      'save',
      'delete',
      'publish',
      'save-latest',
      'history',
      'restore',
      ...UPLOAD_ACTIONS,
    ].includes(action)
  ) {
    return res.status(400).json({ ok: false, error: 'פעולה לא חוקית' })
  }

  const gate = await verifyAdmin({
    idToken: body.idToken,
    adminToken: body.adminToken,
  })
  if (!gate.ok) {
    return res.status(gate.status).json({ ok: false, error: gate.error })
  }

  // Every MUTATION (everything except 'load') additionally requires a
  // fresh step-up token — a live passkey assertion minted in the last
  // 2 minutes for the same admin. Reading the draft doesn't. The later
  // steps of an upload carry the ticket its confirmed start gave them.
  const byTicket = action.startsWith('upload-') && action !== 'upload-start'
  if (action !== 'load' && action !== 'history' && !byTicket) {
    const stepUp = verifyStepUpToken((body.stepUpToken || '').trim())
    if (!stepUp || stepUp.email.toLowerCase() !== gate.email.toLowerCase()) {
      return res
        .status(403)
        .json({ ok: false, error: 'נדרש אימות ביומטרי לפעולה הזו' })
    }
  }

  try {
    if (action.startsWith('upload-')) {
      const email = gate.email
      const t = byTicket ? readTicket(body.ticket, email) : null
      const out =
        action === 'upload-part' ? await uploadPart(t!, body.kind, body.part)
          : action === 'upload-finish' ? await uploadFinish(t!, body.etags)
            : action === 'upload-status' ? await uploadStatus(t!)
              : action === 'upload-cancel' ? await uploadCancel(t!)
                : await uploadStart(body.upload, email)
      return res.status(200).json({ ok: true, ...out })
    }

    const app = getFirebase()
    const db = getFirestore(app)
    const draftRef = db.collection('appReleases').doc(RELEASE_DRAFT)
    const latestRef = db.collection('appReleases').doc(RELEASE_LATEST)

    if (action === 'history') {
      const snap = await db.collection('appReleases').get()
      const items = snap.docs
        .filter((d) => d.id.startsWith(HISTORY_PREFIX))
        .map((d) => ({ id: d.id, ...(d.data() as ReleaseDoc & { archivedAt?: string }) }))
        .sort((a, b) => (b.archivedAt || '').localeCompare(a.archivedAt || ''))
      return res.status(200).json({ ok: true, items })
    }

    if (action === 'restore') {
      const id = String(body.id || '')
      if (!id.startsWith(HISTORY_PREFIX)) {
        return res.status(400).json({ ok: false, error: 'מזהה לא חוקי' })
      }
      const snap = await db.collection('appReleases').doc(id).get()
      if (!snap.exists) {
        return res.status(404).json({ ok: false, error: 'הגרסה לא נמצאה' })
      }
      const src = snap.data() as ReleaseDoc
      // שחזור = פרסום מחדש של אותו תוכן, עם חותמת-זמן חדשה. הרשומה
      // המקורית נשארת בהיסטוריה כמות שהיא.
      const restored: ReleaseDoc = {
        ...cleanDraft(src),
        draft: false,
        publishedAt: new Date().toISOString(),
      }
      await latestRef.set(restored)
      await archive(db, restored, gate.email, id)
      return res.status(200).json({ ok: true, release: restored })
    }

    if (action === 'load') {
      const [snap, latestSnap, staging] = await Promise.all([
        draftRef.get(),
        latestRef.get(),
        tidy(),
      ])
      return res.status(200).json({
        ok: true,
        draft: snap.exists ? snap.data() : null,
        latest: latestSnap.exists ? latestSnap.data() : null,
        staging,
      })
    }

    if (action === 'save') {
      const cleaned = cleanDraft(body.release)
      if (!cleaned.version) {
        return res
          .status(400)
          .json({ ok: false, error: 'חסר מספר גרסה לטיוטה' })
      }
      await draftRef.set(cleaned)
      return res.status(200).json({ ok: true, draft: cleaned })
    }

    if (action === 'delete') {
      await draftRef.delete().catch(() => undefined)
      return res.status(200).json({ ok: true })
    }

    // action === 'save-latest' — write directly to the LIVE release
    // doc (edit-in-place). `publish:true` makes it visible to users
    // (draft:false) and stamps publishedAt; otherwise it's parked as
    // a not-yet-public draft on the latest doc.
    if (action === 'save-latest') {
      const r = (body.release as Partial<ReleaseDoc>) || {}
      const cleaned = cleanDraft(r)
      if (!cleaned.version) {
        return res.status(400).json({ ok: false, error: 'חסר מספר גרסה' })
      }
      const publish = body.publish === true
      const finalDoc: ReleaseDoc = {
        ...cleaned,
        draft: !publish,
      }
      if (publish) finalDoc.publishedAt = new Date().toISOString()
      else if (typeof r.publishedAt === 'string')
        finalDoc.publishedAt = r.publishedAt
      await latestRef.set(finalDoc)
      // כל פרסום נשמר גם כרשומת-היסטוריה. בלי זה כל עדכון דורס את
      // קודמו ואין דרך לחזור אחורה.
      if (publish) await archive(db, finalDoc, gate.email)
      return res.status(200).json({ ok: true, release: finalDoc })
    }

    // action === 'publish' — promote draft → latest, stamp the
    // publish timestamp, and clean up the draft. We do this with
    // an explicit read-then-two-writes rather than a transaction
    // because the two docs are independent — there's no race we
    // care about here (only admins call this, one at a time).
    const draftSnap = await draftRef.get()
    if (!draftSnap.exists) {
      return res.status(404).json({ ok: false, error: 'אין טיוטה לפרסום' })
    }
    const draftData = draftSnap.data() as ReleaseDoc
    const published: ReleaseDoc = {
      ...draftData,
      draft: false,
      publishedAt: new Date().toISOString(),
    }
    await latestRef.set(published)
    await archive(db, published, gate.email)
    await draftRef.delete().catch(() => undefined)
    return res.status(200).json({ ok: true, release: published })
  } catch (err) {
    if (err instanceof Said) {
      return res.status(err.status).json({ ok: false, error: err.message })
    }
    console.error('admin/draft-release failed', err)
    if (action.startsWith('upload-')) {
      return res.status(500).json({ ok: false, error: 'משהו השתבש בשרת. נסו שוב' })
    }
    const message = err instanceof Error ? err.message : 'שגיאה לא ידועה'
    return res.status(500).json({ ok: false, error: message })
  }
}
