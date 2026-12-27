import { useEffect, useState } from 'react'
import { RefreshCw, Loader2, AlertTriangle, Coins, ChevronDown } from 'lucide-react'
import { getAdminIdToken } from '../../lib/adminApi'
import {
  cachedAdminApi,
  peekAdminCache,
  cachedCall,
  peekCall,
} from '../../lib/adminCache'
import { ChargesTable, FeesByProvider, RatesCard, fmt } from './charges'
import type { ChargeRow, Money, ProviderId, ProviderRates, ProviderSums } from './charges'

type UsageResp = {
  firestore?: {
    configured?: boolean
    reads?: number
    writes?: number
    costTotal?: number
  }
}
function dbFromUsage(j: UsageResp | undefined): DbUsage | null {
  if (!j?.firestore) return null
  return {
    configured: j.firestore.configured === true,
    reads: j.firestore.reads || 0,
    writes: j.firestore.writes || 0,
    costTotal: j.firestore.costTotal,
  }
}

interface PartnerRow {
  code: string
  name: string
  amount: Money
}
interface MonthRow {
  month: string
  gross: Money
  fee: Money
  vat: Money
  net: Money
  refunded?: Money
  providers?: ProviderSums
  charges?: ChargeRow[]
  partners: PartnerRow[]
  ownerFinal: Money
}
interface RevenueReport {
  /** the company new purchases go through */
  provider?: ProviderId
  rates?: ProviderRates
  receiptsEnabled?: boolean
  vatPercent?: number
  months: MonthRow[]
  totals: {
    gross: Money
    fee: Money
    vat: Money
    net: Money
    partners: PartnerRow[]
    ownerFinal: Money
  }
  cloudflare?: {
    costUsd: number
    costIls: number
    fxRate: number
  }
}

/** Live Firestore usage + projected monthly cost (from admin-usage). */
interface DbUsage {
  configured: boolean
  reads: number
  writes: number
  /** Server-computed monthly USD (preferred). */
  costTotal?: number
}

/* Firestore free tier is PER DAY; overage is pay-per-use. Rates match
 * the dashboard caption. Monthly estimate = daily overage × 30. Used as
 * a fallback only — the server now returns costTotal directly. */
const FS_FREE_READS_DAY = 50_000
const FS_FREE_WRITES_DAY = 20_000
const FS_READ_USD_PER = 0.03 / 100_000
const FS_WRITE_USD_PER = 0.18 / 100_000
function estimateDbMonthlyUsd(u: DbUsage | null): number {
  if (!u || !u.configured) return 0
  if (typeof u.costTotal === 'number') return u.costTotal
  const billReads = Math.max(0, u.reads - FS_FREE_READS_DAY) * 30
  const billWrites = Math.max(0, u.writes - FS_FREE_WRITES_DAY) * 30
  return billReads * FS_READ_USD_PER + billWrites * FS_WRITE_USD_PER
}

function fmtMonth(m: string): string {
  if (m === 'unknown') return 'ללא תאריך'
  return `${m.slice(5, 7)}/${m.slice(0, 4)}`
}
/** Current calendar month as the report's `YYYY-MM` key. */
function monthKeyNow(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}
/** A zeroed month, so a month with no income still renders (and still shows
 *  the infra costs it's carrying — a real negative is the honest answer). */
function emptyMonth(month: string): MonthRow {
  return { month, gross: {}, fee: {}, vat: {}, net: {}, partners: [], ownerFinal: {} }
}
/** Subtract a ₪ amount (the converted Cloudflare cost) from the ILS
 *  bucket of a multi-currency Money, leaving other currencies intact. */
function subtractIls(m: Money | undefined, ils: number): Money {
  const out: Money = { ...(m || {}) }
  if (ils) out.ILS = (out.ILS || 0) - ils
  return out
}
/** Sum a list of multi-currency Money objects into one. */
function sumMoney(list: Money[]): Money {
  const out: Money = {}
  for (const m of list)
    for (const [c, v] of Object.entries(m || {})) out[c] = (out[c] || 0) + v
  return out
}

export default function RevenueTab({
  onAuthExpired,
}: {
  onAuthExpired: () => void
}) {
  const [data, setData] = useState<RevenueReport | null>(
    peekAdminCache<RevenueReport>('admin-revenue-report') ?? null,
  )
  const [db, setDb] = useState<DbUsage | null>(
    dbFromUsage(peekCall<UsageResp>('admin-usage')),
  )
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  /** Which month's full breakdown is open in the list below. */
  const [openMonth, setOpenMonth] = useState<string | null>(null)

  const nowKey = monthKeyNow()
  const thisMonth =
    data?.months.find((m) => m.month === nowKey) ?? emptyMonth(nowKey)

  async function load(force = false) {
    setError('')
    if (force) setRefreshing(true)
    try {
      const r = await cachedAdminApi<RevenueReport>(
        'admin-revenue-report',
        {},
        { force },
      )
      setData(r)
    } catch (e) {
      const err = e as Error & { code?: string }
      if (err.code === 'auth') {
        if (force) setRefreshing(false)
        return onAuthExpired()
      }
      setError(err.message || 'טעינה נכשלה')
    }
    // Live Firestore usage → estimated monthly DB cost. Shares the
    // admin-usage cache with the dashboard. Best-effort: a failure here
    // just hides the DB line, it never blocks the report.
    try {
      const idToken = await getAdminIdToken()
      if (idToken) {
        const j = await cachedCall<UsageResp>(
          'admin-usage',
          async () => {
            const resp = await fetch('/api/revisions?action=admin-usage', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken }),
            })
            return (await resp.json()) as UsageResp
          },
          { force },
        )
        setDb(dbFromUsage(j))
      }
    } catch {
      setDb(null)
    } finally {
      if (force) setRefreshing(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="space-y-5">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-3xl font-bold font-display text-fg">הכנסות</h2>
          <p className="mt-1 text-sm text-fg-muted">
            השורה התחתונה של החודש הנוכחי. למטה כל חודש בנפרד, ולחיצה עליו פותחת
            פירוט מלא וכל עסקה: דרך איזו חברה שולמה, מה הייתה העמלה ואם הוחזרה.
          </p>
        </div>
        <button
          type="button"
          onClick={() => load(true)}
          disabled={refreshing}
          className="flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs text-fg transition-colors hover:bg-popover disabled:opacity-60"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
          />{' '}
          {refreshing ? 'מרענן…' : 'רענן'}
        </button>
      </header>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" /> {error}
        </div>
      )}

      {data === null ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-border py-10 text-sm text-fg-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> טוען…
        </div>
      ) : (
        <>
          {/* Profit waterfall for THIS MONTH — gross → −fees → −partners →
              −Cloudflare → −database → what's left. Scoping it to the current
              month also makes it internally consistent: the infra costs below
              are monthly, so subtracting them from all-time income (the old
              behaviour) never described a real period. */}
          <PnLCard
            totals={thisMonth}
            cloudflare={data.cloudflare}
            db={db}
            receiptsEnabled={data.receiptsEnabled !== false}
            periodLabel={fmtMonth(thisMonth.month)}
          />

          {/* Per-partner totals for the current month */}
          {thisMonth.partners.length > 0 && (
            <div className="rounded-2xl border border-border bg-card p-5">
              <div className="mb-3 flex items-center gap-2 text-sm font-medium text-fg">
                <Coins className="h-4 w-4 text-primary" />
                מגיע לשותפים ({fmtMonth(thisMonth.month)})
              </div>
              <div className="space-y-1.5">
                {thisMonth.partners.map((p) => (
                  <div
                    key={p.code}
                    className="flex items-center justify-between rounded-lg bg-background px-3 py-2 text-sm"
                  >
                    <span className="text-fg">{p.name}</span>
                    <span className="font-medium text-fg" dir="ltr">
                      {fmt(p.amount)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Per-month breakdown */}
          {data.months.length === 0 ? (
            <div className="rounded-2xl border border-border py-10 text-center text-sm text-fg-muted">
              אין עדיין הכנסות.
            </div>
          ) : (
            <div className="space-y-3">
              {data.months.map((m) => {
                const open = openMonth === m.month
                return (
                  <div
                    key={m.month}
                    className="overflow-hidden rounded-2xl border border-border bg-card"
                  >
                    <button
                      type="button"
                      onClick={() => setOpenMonth(open ? null : m.month)}
                      aria-expanded={open}
                      className="w-full p-5 text-right transition-colors hover:bg-popover/60"
                    >
                      <div className="mb-3 flex items-center justify-between gap-3">
                        <span className="flex items-center gap-2 font-display text-lg text-fg">
                          <ChevronDown
                            className={`h-4 w-4 text-fg-muted transition-transform ${open ? 'rotate-180' : ''}`}
                            aria-hidden
                          />
                          {fmtMonth(m.month)}
                          {m.month === nowKey && (
                            <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary">
                              החודש
                            </span>
                          )}
                        </span>
                        <span className="text-xs text-fg-muted">
                          נשאר לך:{' '}
                          <bdi dir="ltr" className="text-fg">{fmt(m.ownerFinal)}</bdi>
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <Mini label="ברוטו" value={fmt(m.gross)} />
                        <Mini label="עמלת סליקה" value={fmt(m.fee)} />
                        <Mini label="נטו" value={fmt(m.net)} />
                      </div>
                    </button>

                    {open && (
                      <div className="border-t border-border px-5 pb-5 pt-1.5">
                        {/* Full waterfall for this month. Infra costs are only
                            known for the CURRENT month (they're live readings,
                            not history), so they're shown there only — better
                            an omitted line than a fabricated one. */}
                        <IncomeRows m={m} />
                        {data.receiptsEnabled === false && (
                          <PnLRow
                            label={'מע"מ (עסקת אקראי)'}
                            value={fmt(m.vat)}
                            deduct
                          />
                        )}
                        <PnLRow
                          label={
                            data.receiptsEnabled === false
                              ? 'נטו (אחרי סליקה ומע"מ)'
                              : 'נטו (אחרי סליקה)'
                          }
                          value={fmt(m.net)}
                          subtotal
                        />
                        {m.partners.length > 0 && (
                          <>
                            <PnLRow
                              label="חלוקה לשותפים"
                              value={fmt(sumMoney(m.partners.map((p) => p.amount)))}
                              deduct
                            />
                            <div className="mb-1 space-y-1 rounded-lg bg-background px-3 py-2">
                              {m.partners.map((p) => (
                                <div
                                  key={p.code}
                                  className="flex items-center justify-between text-xs"
                                >
                                  <span className="text-fg-muted">{p.name}</span>
                                  <span className="text-fg-muted" dir="ltr">
                                    {fmt(p.amount)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </>
                        )}
                        <PnLRow label="נשאר לך" value={fmt(m.ownerFinal)} hero />
                        {m.charges && (
                          <div className="mt-4">
                            <div className="mb-1.5 text-xs font-medium text-fg">העסקאות של החודש</div>
                            <ChargesTable rows={m.charges} partner={m.partners.length ? 'named' : undefined} />
                          </div>
                        )}
                        {m.month !== nowKey && (
                          <p className="mt-2 text-[10px] leading-relaxed text-fg-faint">
                            עלויות התשתית (Cloudflare, מסד נתונים) נמדדות בזמן
                            אמת ולכן מוצגות רק לחודש הנוכחי.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <RatesCard rates={data.rates} active={data.provider} />
        </>
      )}
    </div>
  )
}

/* ── Profit waterfall ─────────────────────────────────────────────
 *  One coherent P&L statement read top-to-bottom: every line is a
 *  single step, deductions are marked with "−" + an arrow, subtotals
 *  get a divider, and the final take is the hero row. Replaces the old
 *  4-card grid + separate bottom-line box (which repeated "אחרי
 *  שותפים" twice). */
function PnLCard({
  totals,
  cloudflare,
  db,
  receiptsEnabled,
  periodLabel,
}: {
  totals: MonthRow
  cloudflare?: RevenueReport['cloudflare']
  db: DbUsage | null
  /** When false (עסקת אקראי mode) the owner remits VAT himself, so it's
   *  shown as an explicit deduction in the waterfall. */
  receiptsEnabled: boolean
  /** The period this statement covers, e.g. "09/2026". */
  periodLabel: string
}) {
  const fxRate = cloudflare?.fxRate || 3.7
  const partnerTotal = sumMoney(totals.partners.map((p) => p.amount))
  const dbUsd = estimateDbMonthlyUsd(db)
  const dbIls = dbUsd * fxRate
  // Bottom line = owner take − Cloudflare (R2) − database (Firestore).
  const afterCf = subtractIls(totals.ownerFinal, cloudflare?.costIls || 0)
  const finalNet = subtractIls(afterCf, dbIls)
  const cfValue = cloudflare
    ? `${cloudflare.costUsd.toFixed(2)} $ ≈ ${cloudflare.costIls.toFixed(2)} ₪`
    : '—'
  const dbValue =
    db && db.configured
      ? `${dbUsd.toFixed(2)} $ ≈ ${dbIls.toFixed(2)} ₪`
      : '—'
  const cfState =
    cloudflare && cloudflare.costUsd > 0
      ? 'מעל החינם'
      : '$0 · מתחת ל-10GB החינמיים'
  const dbState =
    dbUsd > 0 ? 'מעל מכסת החינם' : '$0 · בתוך מכסת החינם היומית'
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
        <div>
          <h3 className="text-sm font-semibold text-fg">שורת רווח</h3>
          <p className="mt-0.5 text-[11px] text-fg-faint">
            מהברוטו ועד מה שנשאר לך ביד, אחרי כל העלויות
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-primary/15 px-2.5 py-1 text-[11px] font-medium text-primary">
          {periodLabel}
        </span>
      </div>
      <div className="px-5 py-1.5">
        <IncomeRows m={totals} />
        {!receiptsEnabled && (
          <PnLRow label={'מע"מ (עסקת אקראי)'} value={fmt(totals.vat)} deduct />
        )}
        <PnLRow
          label={
            receiptsEnabled ? 'נטו (אחרי סליקה)' : 'נטו (אחרי סליקה ומע"מ)'
          }
          value={fmt(totals.net)}
          subtotal
        />
        <PnLRow label="חלוקה לשותפים" value={fmt(partnerTotal)} deduct />
        <PnLRow
          label="עלות Cloudflare R2 (חודשי)"
          value={cfValue}
          deduct
        />
        <PnLRow
          label="עלות Cloudflare Worker (חודשי)"
          value="0.00 $ ≈ 0.00 ₪"
          deduct
        />
        <PnLRow
          label="עלות מסד נתונים (חודשי)"
          value={dbValue}
          deduct
        />
        <PnLRow label="נשאר לך נטו" value={fmt(finalNet)} hero />
      </div>
      <div className="border-t border-border bg-background/40 px-5 py-2.5">
        <p className="text-[10px] leading-relaxed text-fg-faint">
          ההכנסות הן של החודש הנוכחי בלבד; עלויות התשתית חודשיות שוטפות.
          Cloudflare R2 (לפי שימוש; כרגע {cfState}); Cloudflare Worker (תוכנית
          חינמית, $0; מעבר ל-100K בקשות ביום נחסם, לא מחויב); מסד נתונים
          (Firestore: הערכה לפי השימוש ב-24 השעות האחרונות × 30; כרגע {dbState})
          {cloudflare ? `; שער המרה ≈ ${cloudflare.fxRate.toFixed(2)} ₪/$` : ''}.
        </p>
      </div>
    </div>
  )
}

/** From what customers paid down to the companies' fees. */
function IncomeRows({ m }: { m: MonthRow }) {
  const refunded = m.refunded || {}
  const any = Object.values(refunded).some((v) => v > 0)
  return (
    <>
      {any && (
        <>
          <PnLRow label="נגבה מהלקוחות" value={fmt(sumMoney([m.gross, refunded]))} />
          <PnLRow label="הוחזר ללקוחות" value={fmt(refunded)} deduct />
        </>
      )}
      <PnLRow label={any ? 'הכנסות ברוטו, אחרי החזרים' : 'הכנסות ברוטו'} value={fmt(m.gross)} />
      <PnLRow label="עמלות סליקה" value={fmt(m.fee)} deduct />
      <FeesByProvider sums={m.providers} />
    </>
  )
}

function PnLRow({
  label,
  value,
  deduct,
  subtotal,
  hero,
}: {
  label: string
  value: string
  deduct?: boolean
  subtotal?: boolean
  hero?: boolean
}) {
  return (
    <div
      className={
        'flex items-center justify-between gap-3 ' +
        (hero
          ? 'mt-1.5 rounded-xl bg-success/[0.08] px-3 py-3'
          : 'px-1 py-2.5') +
        (subtotal ? ' border-t border-border' : '')
      }
    >
      <span
        className={
          'flex items-center gap-1.5 text-sm ' +
          (hero
            ? 'font-bold text-fg'
            : subtotal
              ? 'font-medium text-fg'
              : 'text-fg-muted')
        }
      >
        {deduct && (
          <span className="text-fg-faint" aria-hidden>
            ↓
          </span>
        )}
        {label}
      </span>
      <span
        dir="ltr"
        className={
          'tabular-nums ' +
          (hero
            ? 'text-xl font-bold text-success'
            : deduct
              ? 'text-fg-muted'
              : subtotal
                ? 'text-base font-semibold text-fg'
                : 'text-base text-fg')
        }
      >
        {deduct && value !== '—' ? `− ${value}` : value}
      </span>
    </div>
  )
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-background px-2 py-2">
      <div className="text-sm font-medium text-fg"><bdi dir="ltr">{value}</bdi></div>
      <div className="text-[10px] text-fg-muted">{label}</div>
    </div>
  )
}
