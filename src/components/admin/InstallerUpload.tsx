import { useEffect, useRef, useState } from 'react'
import { CheckCircle, Loader2, UploadCloud, X } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  cancelUpload,
  clearUpload,
  getUpload,
  isBusy,
  moveAgain,
  onUpload,
  resumeUpload,
  sortFiles,
  startUpload,
  versionIn,
  type Kind,
  type Picked,
  type UploadState,
} from '@/lib/releaseUpload'

const SYSTEM: Record<Kind, string> = { mac: 'macOS', win: 'Windows' }
const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}GB` : `${Math.round(n / 1e6)}MB`)

function left(s: UploadState): string {
  const secs = (Date.now() - s.since) / 1000
  if (secs < 4 || s.sent < 8e6) return ''
  const rest = ((s.total - s.sent) * secs) / s.sent
  return rest < 60 ? 'נותרה פחות מדקה' : rest < 90 ? 'נותרה כדקה' : `נותרו כ־${Math.round(rest / 60)} דקות`
}

/** The installers of the version being written, on their way to GitHub. The links come back into
 *  the form by themselves; nothing here reaches the users. */
export function InstallerUpload({ version, onVersion, onLinks }: {
  version: string
  onVersion: (v: string) => void
  onLinks: (links: Partial<Record<Kind, string>>) => void
}) {
  const [up, setUp] = useState(getUpload)
  const [picked, setPicked] = useState<Picked>({})
  const [wrong, setWrong] = useState('')
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const off = onUpload(setUp)
    resumeUpload()
    // What changed between the first drawing and now.
    setUp(getUpload())
    return off
  }, [])
  const give = useRef(onLinks)
  give.current = onLinks
  useEffect(() => {
    if (up.phase === 'done' && up.version === version) give.current(up.links)
  }, [up, version])

  function take(files: Iterable<File>) {
    const got = sortFiles(files)
    setWrong(got.other ? `${got.other} הוא לא קובץ התקנה. צריך קובץ pkg למק וקובץ exe לווינדוס` : '')
    if (!got.picked.mac && !got.picked.win) return
    clearUpload()
    setPicked((p) => ({ ...p, ...got.picked }))
    if (got.version) onVersion(got.version)
  }

  const kinds = (['mac', 'win'] as const).filter((k) => picked[k])
  // Each by its own name: the server gives the files their names by the version of the form.
  const odd = kinds.find((k) => versionIn(picked[k]!.name) && versionIn(picked[k]!.name) !== version.trim())
  const busy = isBusy(up)
  const pct = up.total ? Math.min(100, (up.sent / up.total) * 100) : 0

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4" data-installers>
      <div className="text-xs font-semibold text-foreground">
        קבצי ההתקנה
        <span className="mr-2 font-normal text-muted-foreground">עולים לגיטהאב, והקישורים נכנסים לטופס לבד. למשתמשים לא נשלח כלום עד הפרסום</span>
      </div>

      {busy ? (
        <div className="space-y-2 text-xs">
          <div className="flex items-baseline justify-between gap-3">
            <span className="flex items-center gap-2 text-foreground">
              {up.phase !== 'uploading' && <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />}
              {up.phase === 'checking' ? 'בודק את הקבצים' : up.phase === 'uploading' ? `מעלה את גרסה ${up.version}` : up.told ? 'גיטהאב לוקח את הקבצים. זה יכול לקחת כמה דקות' : 'הקבצים עלו. מעביר אותם לגיטהאב'}
            </span>
            {up.phase === 'uploading' && (
              <bdi dir="ltr" className="tabular-nums text-muted-foreground">
                {size(up.sent)} / {size(up.total)}
              </bdi>
            )}
          </div>
          {up.phase !== 'checking' && (
            <div className="h-1.5 overflow-hidden rounded-full bg-secondary" role="progressbar" aria-label="העלאת קבצי ההתקנה" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
              <div className={cn('h-full bg-primary transition-[width] duration-300', up.phase === 'moving' && 'animate-pulse')} style={{ width: `${up.phase === 'moving' ? 100 : pct}%` }} />
            </div>
          )}
          <div className="flex items-center justify-between gap-3 text-muted-foreground">
            <span>
              {up.phase === 'moving' && up.told ? 'אפשר כבר לסגור את הדף. כשתחזרו לכאן הקישורים יחכו לכם' : [up.phase === 'uploading' && left(up), up.phase === 'moving' ? 'עוד רגע, לא לסגור את הדף' : 'אפשר לעבור ללשונית אחרת בפאנל, רק לא לסגור את הדף'].filter(Boolean).join('. ')}
            </span>
            {up.phase !== 'moving' && (
              <Button variant="ghost" size="sm" onClick={cancelUpload}>
                <X className="h-3.5 w-3.5" />
                עצירת ההעלאה
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div
            onDragOver={(e) => (e.preventDefault(), setOver(true))}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => (e.preventDefault(), setOver(false), take(e.dataTransfer.files))}
            className={cn('flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border border-dashed p-3', over ? 'border-primary' : 'border-border')}
          >
            <Button variant="secondary" size="sm" onClick={() => input.current?.click()}>
              בחירת קבצים
            </Button>
            <input ref={input} type="file" multiple accept=".pkg,.exe" className="hidden" onChange={(e) => (take(e.target.files || []), (e.target.value = ''))} />
            {kinds.length === 0 ? (
              <span className="text-xs text-muted-foreground">או גרירה של שני הקבצים לכאן, למק ולווינדוס ביחד</span>
            ) : (
              (['mac', 'win'] as const).map((k) => (
                <span key={k} className="min-w-0 text-xs">
                  <span className="block text-muted-foreground">{SYSTEM[k]}</span>
                  {picked[k] ? (
                    <bdi dir="ltr" className="block truncate text-foreground">
                      {picked[k]!.name} <span className="text-muted-foreground">{size(picked[k]!.size)}</span>
                    </bdi>
                  ) : (
                    <span className="text-muted-foreground">לא נבחר</span>
                  )}
                </span>
              ))
            )}
          </div>

          {(wrong || odd) && (
            <div role="alert" className="text-xs text-destructive">
              {wrong || `הקובץ ל־${SYSTEM[odd!]} הוא של גרסה ${versionIn(picked[odd!]!.name)}, ובטופס ${version.trim() ? `כתובה גרסה ${version.trim()}` : 'לא כתובה גרסה'}`}
            </div>
          )}
          {up.phase === 'failed' && (
            <div role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {up.error}
              {up.run && (
                <>
                  .{' '}
                  <a href={up.run} target="_blank" rel="noreferrer" className="underline">
                    מה קרה שם
                  </a>
                </>
              )}
            </div>
          )}
          {up.phase === 'done' && (
            <div className="flex items-center gap-1.5 text-xs text-foreground">
              <CheckCircle className="h-3.5 w-3.5 text-success" />
              גרסה {up.version} נמצאת בגיטהאב{up.version === version && ', והקישורים בטופס'}
              {/* The form was opened again in the meantime, and starts from the version before. */}
              {up.version !== version && (
                <Button variant="secondary" size="sm" className="mr-2" onClick={() => onVersion(up.version)}>
                  הכנסת הקישורים לטופס
                </Button>
              )}
            </div>
          )}

          {up.phase === 'failed' && up.half ? (
            <Button variant="default" size="sm" onClick={moveAgain}>
              ניסיון נוסף, בלי להעלות שוב
            </Button>
          ) : (
            kinds.length > 0 &&
            up.phase !== 'done' && (
              <Button variant="default" size="sm" disabled={!!odd || !!wrong} onClick={() => void startUpload(version.trim(), picked)}>
                <UploadCloud className="h-4 w-4" />
                {up.phase === 'failed' ? 'ניסיון נוסף' : kinds.length === 2 ? 'העלאת שני הקבצים' : `העלאה, רק ל־${SYSTEM[kinds[0]]}`}
              </Button>
            )
          )}
        </>
      )}
    </div>
  )
}
