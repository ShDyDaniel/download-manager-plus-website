/**
 * The app's installers, from the updates tab to GitHub (docs/app-release-upload.md).
 *
 * The bytes go straight from the browser to our storage, in pieces, and GitHub takes them from
 * there; our server only signs addresses. All of this lives outside React, so that leaving the
 * tab in the middle does not stop it.
 */
import { clearStepUpToken, getAdminIdToken, getStepUpToken, getStoredAdminToken } from './adminApi'
import { isAbortError, putPart } from './r2Upload'

export type Kind = 'mac' | 'win'
export type Picked = Partial<Record<Kind, File>>
export interface UploadState {
  phase: 'idle' | 'checking' | 'uploading' | 'moving' | 'done' | 'failed'
  version: string
  sent: number
  total: number
  /** when the first byte left */
  since: number
  /** GitHub was told, and from here on the page is not needed */
  told: boolean
  error: string
  /** the page of the failed move at GitHub */
  run: string
  /** the files are already in our storage: another try sends nothing again */
  half: boolean
  links: Partial<Record<Kind, string>>
}

const NONE: UploadState = { phase: 'idle', version: '', sent: 0, total: 0, since: 0, told: false, error: '', run: '', half: false, links: {} }
let state = NONE
const subs = new Set<(s: UploadState) => void>()
const set = (p: Partial<UploadState>) => {
  state = { ...state, ...p }
  subs.forEach((f) => f(state))
}
export const getUpload = () => state
export function onUpload(f: (s: UploadState) => void) {
  subs.add(f)
  return () => void subs.delete(f)
}
export const isBusy = (s: UploadState) => s.phase === 'checking' || s.phase === 'uploading' || s.phase === 'moving'

export const versionIn = (name: string) => /(\d+\.\d+\.\d+)/.exec(name)?.[1] || ''

/** Which of the chosen files is for which system, and the version their names carry. */
export function sortFiles(files: Iterable<File>): { picked: Picked; version: string; other: string } {
  const picked: Picked = {}
  let version = ''
  let other = ''
  for (const f of files) {
    const kind: Kind | null = /\.pkg$/i.test(f.name) ? 'mac' : /\.exe$/i.test(f.name) ? 'win' : null
    if (!kind) {
      other = f.name
      continue
    }
    picked[kind] = f
    version ||= versionIn(f.name)
  }
  return { picked, version, other }
}

async function ask<T>(action: string, body: object, fingerprint = false): Promise<T> {
  const send = async () => {
    const idToken = await getAdminIdToken()
    const adminToken = getStoredAdminToken()
    if (!idToken || !adminToken) throw new Error('ההתחברות לפאנל פגה. התחברו שוב ונסו מחדש')
    return fetch('/api/admin/draft-release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, adminToken, ...(fingerprint ? { stepUpToken: await getStepUpToken() } : {}), action, ...body }),
    })
  }
  let r = await send()
  if (r.status === 403 && fingerprint) {
    clearStepUpToken()
    r = await send()
  }
  const j = (await r.json().catch(() => null)) as ({ ok: boolean; error?: string } & T) | null
  if (!j?.ok) throw Object.assign(new Error(j?.error || 'השרת לא ענה. נסו שוב'), { said: !!j?.error, status: r.status })
  return j
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A line that falls for a moment is tried again; a refusal the server gave a reason for is not. */
async function again<T>(what: () => Promise<T>, stop?: AbortSignal): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await what()
    } catch (e) {
      const status = (e as { status?: number }).status || 0
      if (isAbortError(e) || stop?.aborted || i === 5 || (status >= 400 && status < 500)) throw e
      await wait(700 * 2 ** i)
    }
  }
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
const LEFT = 'frameline.releaseUpload'
const leave = (e: BeforeUnloadEvent) => e.preventDefault()
let stop: AbortController | null = null
/** What the last step needs, kept for another try at it alone. */
let kept: { ticket: string; etags?: Partial<Record<Kind, string[]>> } | null = null

export async function startUpload(version: string, picked: Picked): Promise<void> {
  if (isBusy(state)) return
  clearUpload()
  const files = (Object.entries(picked) as [Kind, File][]).filter(([, f]) => f)
  set({ ...NONE, phase: 'checking', version, total: files.reduce((n, [, f]) => n + f.size, 0) })
  stop = new AbortController()
  const { signal } = stop
  window.addEventListener('beforeunload', leave)
  let ticket = ''
  try {
    const list: Array<{ kind: Kind; size: number; sha256: string }> = []
    // One after the other: each is held whole in memory while it is counted.
    for (const [kind, f] of files) {
      const bytes = await f.arrayBuffer().catch(() => {
        throw new Error(`לא הצלחתי לקרוא את ${f.name}. בחרו אותו שוב`)
      })
      list.push({ kind, size: f.size, sha256: hex(await crypto.subtle.digest('SHA-256', bytes)) })
    }
    if (signal.aborted) return set(NONE)
    const start = await ask<{ ticket: string; partBytes: number; links?: UploadState['links'] }>('upload-start', { upload: { version, files: list } }, true)
    if (start.links) return set({ phase: 'done', links: start.links })
    ticket = start.ticket
    set({ phase: 'uploading', since: Date.now() })

    const etags: Partial<Record<Kind, string[]>> = {}
    const sent = new Map<string, number>()
    const jobs = files.flatMap(([kind, f]) => {
      const n = Math.ceil(f.size / start.partBytes)
      etags[kind] = Array(n).fill('')
      return Array.from({ length: n }, (_, i) => ({ kind, f, i }))
    })
    const next = async (): Promise<void> => {
      const job = jobs.shift()
      if (!job) return
      const { kind, f, i } = job
      const id = kind + i
      etags[kind]![i] = await again(async () => {
        sent.set(id, 0)
        const { url } = await ask<{ url: string }>('upload-part', { ticket, kind, part: i + 1 })
        return putPart(url, f.slice(i * start.partBytes, (i + 1) * start.partBytes), signal, (loaded) => {
          sent.set(id, loaded)
          set({ sent: [...sent.values()].reduce((a, b) => a + b, 0) })
        })
      }, signal)
      return next()
    }
    // A few at a time fill a line that one alone does not.
    await Promise.all([next(), next(), next(), next()])
    kept = { ticket, etags }
    await move()
  } catch (e) {
    const cancelled = signal.aborted
    stop.abort()
    if (ticket && state.phase === 'uploading') void ask('upload-cancel', { ticket }).catch(() => undefined)
    set(cancelled ? NONE : { phase: 'failed', half: !!kept, error: (e as Error).message || 'ההעלאה נכשלה' })
  } finally {
    window.removeEventListener('beforeunload', leave)
  }
}

/** Every byte is in our storage. GitHub is asked to take the files from there. */
async function move(): Promise<void> {
  // Every byte is there, so from here on another try needs only the ticket, also after a refresh.
  localStorage.setItem(LEFT, JSON.stringify({ ...kept!, version: state.version }))
  set({ phase: 'moving', told: false, sent: state.total, error: '', run: '' })
  window.addEventListener('beforeunload', leave)
  await again(() => ask('upload-finish', kept!))
  window.removeEventListener('beforeunload', leave)
  set({ told: true })
  await follow(kept!.ticket)
}
export function moveAgain(): void {
  if (!kept || state.phase !== 'failed') return
  move()
    .catch((e: Error) => set({ phase: 'failed', half: true, error: e.message }))
    .finally(() => window.removeEventListener('beforeunload', leave))
}

/** The run that already failed. A new one takes GitHub a few seconds to write down, and until
 *  then the old one is still the last. */
let failed = ''
/** Until GitHub has them. From here on nothing depends on this page. */
async function follow(ticket: string): Promise<void> {
  const since = Date.now()
  while (Date.now() - since < 30 * 60_000) {
    const s = await again(() => ask<{ state: string; links?: UploadState['links']; run?: string; why?: string }>('upload-status', { ticket }))
    if (s.state === 'done') {
      localStorage.removeItem(LEFT)
      kept = null
      return set({ phase: 'done', links: s.links || {} })
    }
    const old = s.state === 'failed' && !!s.run && s.run === failed
    if (s.state === 'failed' && !old) {
      failed = s.run || ''
      return set({ phase: 'failed', half: !!kept, run: s.run || '', error: s.why ? `הקבצים עלו, אבל גיטהאב עצר: ${s.why}` : 'הקבצים עלו, אבל גיטהאב לא הצליח לפתוח את הגרסה' })
    }
    if ((s.state === 'waiting' || old) && Date.now() - since > 2 * 60_000) {
      return set({ phase: 'failed', half: !!kept, error: 'הקבצים עלו, אבל גיטהאב לא התחיל לקחת אותם' })
    }
    await wait(5000)
  }
  throw new Error('גיטהאב עוד לא סיים. בדקו בעוד כמה דקות אם הגרסה מופיעה שם')
}

export function cancelUpload(): void {
  if (state.phase === 'checking' || state.phase === 'uploading') stop?.abort()
}
export function clearUpload(force = false): void {
  if (isBusy(state) && !force) return
  localStorage.removeItem(LEFT)
  kept = null
  failed = ''
  set(NONE)
}

/** The page was closed while GitHub was still taking the files: go on watching. */
export function resumeUpload(): void {
  if (state.phase !== 'idle') return
  try {
    const { version, ...left } = JSON.parse(localStorage.getItem(LEFT) || '') as NonNullable<typeof kept> & { version: string }
    kept = left
    set({ ...NONE, phase: 'moving', told: true, version })
    follow(kept.ticket).catch((e: Error & { status?: number }) => {
      // An old ticket is nothing to tell about.
      if (e.status === 403) return clearUpload(true)
      set({ phase: 'failed', half: true, error: e.message })
    })
  } catch {
    /* nothing was left */
  }
}
