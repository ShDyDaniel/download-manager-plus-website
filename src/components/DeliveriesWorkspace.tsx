import { useCallback, useEffect, useState } from 'react'
import {
  Loader2,
  Trash2,
} from 'lucide-react'
import {
  deleteDelivery,
  fetchStorageBackend,
  fetchStorageState,
  formatBytes,
  listDeliveries,
  type DeliveryRow,
} from '../lib/revisionsApi'
import { cn } from '../lib/cn'
import { SITE_ORIGIN } from '../lib/site'
import { DeliveryComposerModal } from './workspace/deliveries/DeliveryComposerModal'
import '../styles/app-ui.css'
import { Marks } from './live/Marks'
import { StorageMeter } from './workspace/StorageMeter'

/**
 * DeliveriesWorkspace — the web editor side of "מסירה ללקוח".
 * Mounted by /deliveries once ProWorkspaceShell confirms the user
 * is signed in + Pro. Looks EXACTLY like the desktop DeliveriesPage
 * (same markup + classes, rendered with the app's theme inside
 * `.app-ui` — see src/styles/app-ui.css): add button → composer modal
 * → list → storage bar. Uploads from the browser (uploadFileToR2
 * with initAction 'delivery-upload-init') and authenticates with the
 * website session JWT instead of a Firebase ID token.
 *
 * Desktop twin: src/pages/DeliveriesPage.tsx in the app repo. Keep the
 * markup in step with it.
 */

const SITE = SITE_ORIGIN

function expiryLabel(expiresAt: number): string {
  const ms = expiresAt - Date.now()
  if (ms <= 0) return 'פג'
  const totalHours = Math.floor(ms / (60 * 60 * 1000))
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  const dPart = days > 0 ? `${days} ${days === 1 ? 'יום' : 'ימים'}` : ''
  const hPart = hours > 0 ? `${hours} ${hours === 1 ? 'שעה' : 'שעות'}` : ''
  if (dPart && hPart) return `עוד ${dPart} ו-${hPart}`
  if (dPart) return `עוד ${dPart}`
  if (hPart) return `עוד ${hPart}`
  return 'עוד פחות משעה'
}

export function DeliveriesWorkspace() {
  const [storage, setStorage] = useState<{
    usedBytes: number
    limitBytes: number
  } | null>(null)
  const [deliveries, setDeliveries] = useState<DeliveryRow[]>([])
  const [loading, setLoading] = useState(true)
  const [composerOpen, setComposerOpen] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  // Storage backend — deliveries are R2-only, so Drive accounts get a
  // "contact support" panel instead of the workspace. null = not known
  // yet (don't flash the workspace before we've confirmed).
  const [backend, setBackend] = useState<'r2' | 'drive' | null>(null)

  const refresh = useCallback(async () => {
    const [b, s, d] = await Promise.all([
      fetchStorageBackend().catch(() => 'r2' as const),
      fetchStorageState().catch(() => null),
      listDeliveries().catch(() => []),
    ])
    setBackend(b)
    setStorage(s)
    setDeliveries(d)
    setLoading(false)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  async function copyLink(link: string, id: string) {
    try {
      await navigator.clipboard.writeText(link)
      setCopied(id)
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 1800)
    } catch {
      /* ignore */
    }
  }

  async function confirmDelete(id: string) {
    setPendingDelete(null)
    try {
      await deleteDelivery(id)
      await refresh()
    } catch {
      /* ignore */
    }
  }

  if (backend === 'drive') {
    return <DriveNoAccessPanel />
  }

  return (
    // `.app-ui` switches on the desktop app's theme; its utilities apply to
    // descendants only, so the layout lives on the child.
    <div className="app-ui">
            <div dir="rtl" className="flex flex-col">
        {/* Header + list (matches the revisions tab exactly: centered
            max-w-4xl with py-8/md:py-10 top breathing room). */}
        <div className="behind long flex-1">
          <Marks />
          <div className="w-full px-[var(--edge)] pb-10 pt-6 md:pt-12">
            {/* Header — title on the right (RTL start), primary CTA on
                the left. Same layout + sizing as the revisions tab. */}
            <header className="mb-8 flex items-end justify-between gap-4">
              <div className="min-w-0">
                <h1 className="text-3xl font-bold leading-tight text-foreground md:text-5xl">מסירה ללקוח</h1>
                {storage && (
                  <StorageMeter usedBytes={storage.usedBytes} limitBytes={storage.limitBytes} />
                )}
              </div>

              <button
                type="button"
                onClick={() => setComposerOpen(true)}
                className="inline-flex min-h-[2.5rem] shrink-0 items-center gap-1.5 rounded-lg bg-primary px-6 py-3 text-base font-semibold text-background transition-colors hover:bg-primary/90"
              >
                מסירה חדשה
              </button>
            </header>

            {/* List — three states: loading / empty / list. */}
            {loading ? (
              <div className="flex items-center justify-center py-16">
                <Loader2
                  className="h-5 w-5 animate-spin text-muted-foreground"
                  aria-label="טוען"
                />
              </div>
            ) : deliveries.length === 0 ? (
              <div className="rounded-xl bg-card px-7 py-10">
                <h2 className="mb-2 text-xl font-semibold text-foreground">
                  אין עדיין מסירות
                </h2>
                <p className="max-w-md text-base leading-relaxed text-muted-foreground">
                  לחצו על "מסירה חדשה" כדי להעלות סרטון סופי ולקבל קישור
                  לשליחה ללקוח.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-border overflow-hidden rounded-xl bg-card">
                {deliveries.map((d) => {
                  const link = `${SITE}/deliver/${d.shareToken}`
                  const expired = d.expiresAt <= Date.now()
                  return (
                    <div
                      key={d.id}
                      className="px-5 py-5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 sm:flex-nowrap">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="truncate text-lg font-semibold text-foreground">
                              {d.title || 'מסירה ללקוח'}
                            </p>
                          </div>
                          <p className="text-sm text-muted-foreground">
                            {d.videoCount === 1 ? 'סרטון אחד' : `${d.videoCount} סרטונים`},{' '}
                            <bdi dir="ltr">{formatBytes(d.sizeBytes)}</bdi>
                            {d.hasPassword && ', עם סיסמה'},{' '}
                            <span className={cn(expired && 'text-destructive')}>
                              {expired ? 'הקישור נסגר' : `נסגר בעוד ${expiryLabel(d.expiresAt).replace(/^עוד /, '')}`}
                            </span>
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {!expired && (
                            <button
                              type="button"
                              onClick={() => copyLink(link, d.id)}
                              className="inline-flex h-9 min-w-[7.5rem] items-center justify-center rounded-lg bg-[#3c3c41] px-4 text-sm font-medium text-foreground transition-colors hover:bg-[#47474d]"
                            >
                              {copied === d.id ? 'הועתק' : 'העתקת הקישור'}
                            </button>
                          )}
                          {pendingDelete === d.id ? (
                            <>
                              <button
                                type="button"
                                onClick={() => confirmDelete(d.id)}
                                className="inline-flex h-8 items-center rounded-md bg-destructive px-2.5 text-xs font-medium text-destructive-foreground"
                              >
                                מחיקה
                              </button>
                              <button
                                type="button"
                                onClick={() => setPendingDelete(null)}
                                className="inline-flex h-8 items-center rounded-md border border-border px-2.5 text-xs text-muted-foreground"
                              >
                                ביטול
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setPendingDelete(d.id)}
                              className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-destructive"
                              aria-label="מחיקת מסירה"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>


        <DeliveryComposerModal
          open={composerOpen}
          onClose={() => setComposerOpen(false)}
          onCreated={refresh}
        />
      </div>
    </div>
  )
}

/** Shown when the account's storage backend is Google Drive. Deliveries
 *  are built on our own R2 storage, so Drive accounts can't use the tab —
 *  point them to support. */
function DriveNoAccessPanel() {
  return (
    <div className="app-ui">
      <div
        dir="rtl"
        className="mx-auto flex min-h-[50vh] max-w-xl flex-col items-start justify-center px-6 py-16"
      >
        <h1 className="font-display text-2xl font-semibold text-foreground">
          הטאב אינו זמין בחשבון הזה
        </h1>
        <p className="mt-3 max-w-md text-sm leading-relaxed text-muted-foreground">
          מערכת המסירה ללקוח עובדת מול האחסון שלנו. החשבון שלך מוגדר
          לאחסון ב‑Google Drive, ולכן אין גישה לטאב הזה. כדי לפתוח אותו,
          אפשר לפנות לתמיכה.
        </p>
        <a
          href="mailto:help.frameline@gmail.com?subject=פתיחת%20טאב%20מסירה%20ללקוח"
          className="mt-6 inline-flex min-h-[2.5rem] items-center gap-2 rounded-lg bg-primary px-5 py-2 text-sm font-semibold text-background transition-all hover:bg-primary/90"
        >
          פנייה לתמיכה
        </a>
      </div>
    </div>
  )
}

