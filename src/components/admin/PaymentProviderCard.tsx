import { useState } from 'react'
import { AlertTriangle, CreditCard, Loader2 } from 'lucide-react'
import { adminApi } from '../../lib/adminApi'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'

/** Which company takes new purchases on the site (admin-set-payment-provider,
 *  step-up gated). People who already pay stay where they are. */
export type PaymentInfo = { provider: 'paypal' | 'payme'; paymeReady: boolean; paymeTest: boolean }

const COMPANIES = [
  { id: 'paypal', name: 'PayPal', text: 'הלקוח משלם בחלון של פייפאל, שם מופיעה גם ההצעה לפתוח חשבון.' },
  { id: 'payme', name: 'PayMe', text: 'הלקוח מזין כרטיס בטופס בעברית בתוך האתר, בלי לפתוח חשבון.' },
] as const

export default function PaymentProviderCard({
  info,
  onChange,
  onErr,
}: {
  info: PaymentInfo
  onChange: (i: PaymentInfo) => void
  onErr: (e: unknown) => void
}) {
  const [asking, setAsking] = useState<PaymentInfo['provider'] | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function confirm() {
    if (!asking) return
    setBusy(true)
    setErr('')
    try {
      const r = await adminApi<{ payment: PaymentInfo }>('admin-set-payment-provider', { provider: asking })
      onChange(r.payment)
      setAsking(null)
    } catch (e) {
      const error = e as Error & { code?: string }
      if (error.code === 'auth') return onErr(error)
      setErr(error.message || 'ההחלפה נכשלה')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 rounded-2xl border border-border bg-card p-4">
      <div className="flex items-center gap-2">
        <CreditCard className="h-6 w-6 text-primary" />
        <div>
          <h3 className="text-lg font-bold font-display text-fg">חברת הסליקה</h3>
          <p className="text-xs text-fg-muted">
            דרך מי עוברות הרכישות החדשות באתר. מי שכבר משלם ממשיך בחברה שבה התחיל, והחידושים,
            הביטולים וההחזרים שלו ממשיכים לעבוד כרגיל.
          </p>
        </div>
      </div>
      <div className="grid gap-3 md:grid-cols-2" role="radiogroup" aria-label="חברת הסליקה">
        {COMPANIES.map((c) => {
          const on = info.provider === c.id
          const off = c.id === 'payme' && !info.paymeReady
          return (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={busy || on || off}
              onClick={() => {
                setErr('')
                setAsking(c.id)
              }}
              className={cn(
                'flex flex-col rounded-xl border p-3 text-start transition-colors',
                on ? 'border-primary bg-primary/10' : 'border-border bg-bg-elevated',
                !on && !off && 'hover:border-primary/50',
                off && 'cursor-not-allowed opacity-60',
              )}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="text-sm font-bold text-fg">{c.name}</span>
                {on && <span className="text-[11px] font-semibold text-primary">פעיל עכשיו</span>}
              </span>
              <span className="mt-1 block text-xs text-fg-muted">{c.text}</span>
              {off && (
                <span className="mt-1 block text-xs text-fg-secondary">המפתחות של פיימי עוד לא הוגדרו באתר.</span>
              )}
              {c.id === 'payme' && info.paymeTest && (
                <span className="mt-1 block text-xs text-fg-secondary">סביבת בדיקות: כרטיסים אמיתיים לא יחויבו.</span>
              )}
            </button>
          )
        })}
      </div>
      {asking && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/40 bg-primary/5 px-3 py-2.5">
          <span className="text-sm text-fg">
            להעביר את הרכישות החדשות אל {COMPANIES.find((c) => c.id === asking)!.name}?
          </span>
          <Button onClick={() => void confirm()} disabled={busy} className="gap-2">
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            כן, להעביר
          </Button>
          <Button variant="ghost" onClick={() => setAsking(null)} disabled={busy}>
            ביטול
          </Button>
        </div>
      )}
      {err && (
        <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}
    </div>
  )
}
