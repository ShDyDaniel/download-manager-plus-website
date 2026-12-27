import { cn } from '@/lib/cn'

/** What the income tab and the partners tab show about charges: through which
 *  company each went, what it cost, and what was given back. */
export type Money = Record<string, number>
export type ProviderId = 'paypal' | 'payme'
export type ProviderSums = Record<ProviderId, { count: number; charged: Money; fee: Money }>
export type ProviderRates = Record<
  ProviderId,
  { percent: number; fixed: number; abroad: string; refund: number; dispute: number; note: string }
>
export interface ChargeRow {
  id: string
  at: string
  email: string
  provider: ProviderId
  kind: 'initial' | 'renewal'
  currency: string
  charged: number
  refunded: number
  refundedAt: string
  /** the bank or the company took it back, we didn't give it */
  disputed: boolean
  fee: number
  net: number
  partner: string
  payout: Money
}

const PROVIDERS: ProviderId[] = ['paypal', 'payme']
export const PROVIDER_NAME: Record<ProviderId, string> = { paypal: 'PayPal', payme: 'PayMe' }
const SYM: Record<string, string> = { ILS: '₪', USD: '$', EUR: '€' }

export const one = (v: number, currency: string) => `${v.toFixed(2)} ${SYM[currency] || currency}`
export function fmt(m?: Money): string {
  const parts = Object.entries(m || {})
    .filter(([, v]) => Math.abs(v) > 0.004)
    .map(([c, v]) => one(v, c))
  return parts.length ? parts.join(' · ') : '—'
}
const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' }) : '—')

export function ProviderBadge({ provider }: { provider: ProviderId }) {
  return (
    <span
      dir="ltr"
      className={cn(
        'inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium',
        provider === 'paypal' ? 'bg-sky-500/15 text-sky-300' : 'bg-violet-500/15 text-violet-300',
      )}
    >
      {PROVIDER_NAME[provider]}
    </span>
  )
}

/** The fees of each company that took something, under the total. */
export function FeesByProvider({ sums }: { sums?: ProviderSums }) {
  const used = PROVIDERS.filter((p) => sums?.[p]?.count)
  if (!sums || !used.length) return null
  return (
    <div className="mb-1 space-y-1.5 rounded-lg bg-background px-3 py-2">
      {used.map((p) => (
        <div key={p} className="flex items-center justify-between gap-3 text-xs text-fg-muted">
          <span className="flex flex-wrap items-center gap-2">
            <ProviderBadge provider={p} />
            <span>
              {sums[p].count === 1 ? 'עסקה אחת' : `${sums[p].count} עסקאות`}, נגבו{' '}
              <bdi dir="ltr">{fmt(sums[p].charged)}</bdi>
            </span>
          </span>
          <span dir="ltr" className="tabular-nums">
            {fmt(sums[p].fee)}
          </span>
        </div>
      ))}
    </div>
  )
}

function State({ r }: { r: ChargeRow }) {
  if (!(r.refunded > 0)) return <span className="text-success">שולם</span>
  const all = r.refunded >= r.charged
  return (
    <span className="text-amber-400">
      {r.disputed ? 'הוכחש ונלקח בחזרה' : all ? 'הוחזר במלואו' : 'הוחזר בחלקו'}
      <span className="block text-[11px] text-fg-muted">
        <bdi dir="ltr">{one(r.refunded, r.currency)}</bdi> · <bdi dir="ltr">{day(r.refundedAt)}</bdi>
      </span>
    </span>
  )
}

export function ChargesTable({ rows, partner }: { rows: ChargeRow[]; partner?: 'named' | 'share' }) {
  if (!rows.length) return <div className="text-xs text-fg-muted">עדיין אין עסקאות.</div>
  const th = 'whitespace-nowrap px-3 py-2 font-medium'
  const td = 'whitespace-nowrap px-3 py-2 align-top'
  return (
    <div className="max-h-96 overflow-auto rounded-lg border border-border">
      <table className="w-full text-right text-xs">
        <thead className="sticky top-0 bg-card text-fg-muted">
          <tr className="border-b border-border">
            <th className={th}>תאריך</th>
            <th className={th}>לקוח</th>
            <th className={th}>שולם דרך</th>
            <th className={th}>נגבה</th>
            <th className={th}>עמלת החברה</th>
            <th className={th}>מצב</th>
            <th className={th}>נטו</th>
            {partner && <th className={th}>{partner === 'share' ? 'רווח לשותף' : 'שותף'}</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-border/40 text-fg last:border-0">
              <td className={td}>
                <bdi dir="ltr">{day(r.at)}</bdi>
                <span className="block text-[11px] text-fg-muted">{r.kind === 'renewal' ? 'חידוש' : 'קנייה ראשונה'}</span>
              </td>
              <td className={td}>
                <bdi dir="ltr">{r.email || '—'}</bdi>
              </td>
              <td className={td}>
                <ProviderBadge provider={r.provider} />
              </td>
              <td className={cn(td, 'tabular-nums')}>
                <bdi dir="ltr">{one(r.charged, r.currency)}</bdi>
              </td>
              <td className={cn(td, 'tabular-nums')}>
                <bdi dir="ltr">{one(r.fee, r.currency)}</bdi>
              </td>
              <td className={td}>
                <State r={r} />
              </td>
              <td className={cn(td, 'tabular-nums', r.net < 0 && 'text-destructive')}>
                <bdi dir="ltr">{one(r.net, r.currency)}</bdi>
              </td>
              {partner && (
                <td className={cn(td, 'tabular-nums')}>
                  {partner === 'named' && r.partner && <span className="block">{r.partner}</span>}
                  <bdi dir="ltr">{fmt(r.payout)}</bdi>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Both companies' prices side by side. */
export function RatesCard({ rates, active }: { rates?: ProviderRates; active?: ProviderId }) {
  if (!rates) return null
  const vat = (n: number) => (n * 1.18).toFixed(2)
  const fee = (p: ProviderId, amount: number) => vat((rates[p].percent / 100) * amount + rates[p].fixed)
  const rows: [string, (p: ProviderId) => string][] = [
    ['אחוז מכל עסקה', (p) => `${rates[p].percent}%`],
    ['סכום קבוע לעסקה', (p) => `${rates[p].fixed.toFixed(2)} ₪`],
    ['על 49.90 ₪, כולל מע״מ', (p) => `${fee(p, 49.9)} ₪`],
    ['על 499 ₪, כולל מע״מ', (p) => `${fee(p, 499)} ₪`],
    ['עלות החזר ללקוח', (p) => (rates[p].refund ? `${rates[p].refund.toFixed(2)} ₪` : 'ללא תוספת')],
    ['עלות הכחשת עסקה', (p) => `${rates[p].dispute.toFixed(2)} ₪`],
  ]
  return (
    <div className="rounded-2xl border border-border bg-card p-5">
      <h3 className="text-sm font-semibold text-fg">העמלות של שתי החברות</h3>
      <p className="mt-0.5 text-[11px] leading-relaxed text-fg-faint">
        המחירון לכרטיס ישראלי, לפני מע״מ. בכל עסקה נרשמת העמלה שהחברה שלה דיווחה בפועל, ולא חישוב מהטבלה הזאת.
      </p>
      <table className="mt-3 w-full text-right text-xs">
        <thead>
          <tr className="border-b border-border text-fg-muted">
            <th className="py-2 font-medium" />
            {PROVIDERS.map((p) => (
              <th key={p} className="px-2 py-2 font-medium">
                <ProviderBadge provider={p} />
                {p === active && <span className="ms-1.5 text-[10px] text-primary">פעילה עכשיו</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label} className="border-b border-border/40 last:border-0">
              <td className="py-2 text-fg-muted">{label}</td>
              {PROVIDERS.map((p) => (
                <td key={p} className="px-2 py-2 tabular-nums text-fg">
                  <bdi>{value(p)}</bdi>
                </td>
              ))}
            </tr>
          ))}
          <tr>
            <td className="py-2 align-top text-fg-muted">כרטיס מחו״ל</td>
            {PROVIDERS.map((p) => (
              <td key={p} className="px-2 py-2 align-top text-fg">
                {rates[p].abroad}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
      <p className="mt-2 text-[11px] leading-relaxed text-fg-faint">
        בהחזר ללקוח העמלה המקורית לא חוזרת, ולכן עסקה שהוחזרה משאירה הפסד קטן.
        {PROVIDERS.map((p) => rates[p].note && ` ${PROVIDER_NAME[p]}: ${rates[p].note}`)}
      </p>
    </div>
  )
}
