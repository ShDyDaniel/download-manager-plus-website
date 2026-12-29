import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'
import { Lock, TriangleAlert } from 'lucide-react'
import { Amt } from './CheckoutParts'

/**
 * PayMe's card form, inside our page: the card number, expiry and CVV are
 * PayMe's own fields (iframes from PayMe), so they never reach us. PayMe gives
 * the browser a token for the card and our server charges it
 * (create-subscription with `card`, see "PayMe" in api/paypal.ts).
 *
 * Some banks ask the buyer to confirm: then the whole window goes to the bank
 * and comes back to /buy?payme=<id>, which PaymeReturn below takes from there.
 */

/** Which company takes new purchases (get-tiers). null = not known yet. */
export type Payment = { provider: 'paypal' } | { provider: 'payme'; publicKey: string; test: boolean }
export const PaymentContext = createContext<Payment | null>(null)
export const usePayme = () => {
  const p = useContext(PaymentContext)
  return p?.provider === 'payme' ? p : null
}

type FieldState = { isValid: boolean; isEmpty: boolean; message?: string }
interface PaymeField {
  mount(selector: string): Promise<unknown>
  on(event: 'validity-changed' | 'focus' | 'blur' | 'change', cb: (e: FieldState) => void): void
}
interface PaymeInstance {
  hostedFields(): { create(name: string, options: object): PaymeField }
  tokenize(data: object): Promise<{ token: string }>
}
interface PaymeSdk {
  create(key: string, options: object): Promise<PaymeInstance>
  clientData(test: boolean): Promise<{ hash: string }>
}
const sdkOf = () => (window as unknown as { PayMe?: PaymeSdk }).PayMe

let loading: Promise<PaymeSdk> | null = null
function loadSdk(): Promise<PaymeSdk> {
  loading ??= new Promise<PaymeSdk>((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://cdn.payme.io/hf/v1/hostedfields.js'
    s.async = true
    s.onload = () => {
      const sdk = sdkOf()
      if (sdk) resolve(sdk)
      else reject(new Error('PayMe SDK missing'))
    }
    s.onerror = () => reject(new Error('PayMe SDK failed to load'))
    document.head.appendChild(s)
  }).catch((err) => {
    loading = null // another try may succeed
    throw err
  })
  return loading
}

const hebrew = (t: unknown): t is string => typeof t === 'string' && /[א-ת]/.test(t)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** PayMe turned the shop down and not the card ("Master Merchant MID is not
 *  allowed [434]"): its code, or 0. Nobody should look for a mistake in a good
 *  card. The same list as PAYME_OUR_SIDE in api/paypal.ts. PayMe hides such
 *  codes behind a general ERR-020, with the real one inside `payload`. */
const OUR_SIDE = [434, 420, 109, 130, 163, 200, 201, 251, 252, 401, 403, 720, 20]
function ourSide(e: unknown): number {
  const f = e as { code?: unknown; message?: unknown; payload?: { status_error_code?: unknown; status_error_details?: unknown } }
  const said = [f?.payload?.status_error_code, f?.payload?.status_error_details, f?.message, f?.code].map((x) => String(x ?? ''))
  for (const text of said) {
    if (/master merchant|\bMID\b/i.test(text)) return 434
    const n = Number(/^(?:ERR-)?0*(\d+)$/.exec(text)?.[1] ?? /\[(\d+)\]/.exec(text)?.[1])
    if (OUR_SIDE.includes(n)) return n
  }
  return 0
}

type Answer = {
  ok?: boolean
  state?: 'done' | 'declined' | 'challenge' | 'pending'
  subscriptionId?: string
  redirectUrl?: string
  error?: string
  changed?: boolean
  firstCharge?: number
  recurring?: number
}
async function post(action: string, body: object): Promise<{ status: number; json: Answer }> {
  const r = await fetch(`/api/paypal?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: r.status, json: (await r.json()) as Answer }
}

/** Ask how a purchase stands until there is an answer. null = still unknown. */
async function follow(id: string, tries: number, alive: () => boolean, bankCheck = false): Promise<Answer | null> {
  let none: Answer | null = null // our server never got this purchase
  for (let i = 0; i < tries && alive(); i++) {
    if (i) await wait(3000)
    try {
      const { status, json } = await post('payme-status', { id })
      none = status === 404 ? { state: 'declined', error: json.error } : null
      if (none && bankCheck) return none
      if (json.state === 'done' || json.state === 'declined' || (json.state === 'challenge' && !bankCheck)) return json
    } catch {
      // offline for a moment — ask again
    }
  }
  return none
}

const UNKNOWN =
  'לא קיבלנו עדיין תשובה מחברת האשראי. אל תשלמו שוב: אם החיוב עבר, תקבלו מייל עם המנוי בתוך כמה דקות. אם לא הגיע מייל, כתבו לנו ונבדוק.'

/** Where to go back to when the bank's check fails. */
const BACK_KEY = 'frameline.paymeBack.v1'

const FIELDS = [
  { name: 'cardNumber', label: 'מספר כרטיס', placeholder: '0000 0000 0000 0000', required: 'הזינו את מספר הכרטיס', invalid: 'מספר הכרטיס לא תקין' },
  { name: 'cardExpiration', label: 'תוקף', placeholder: 'MM / YY', required: 'הזינו את התוקף', invalid: 'התוקף לא תקין' },
  { name: 'cvc', label: 'קוד בגב הכרטיס', placeholder: 'CVV', required: 'הזינו את שלוש הספרות', invalid: 'הקוד לא תקין' },
] as const
type FieldName = (typeof FIELDS)[number]['name']

export function CardForm({
  payme,
  email,
  payNow,
  recurring,
  sym,
  cycleWord,
  request,
  error,
  onError,
  onPaying,
  onDone,
}: {
  payme: { publicKey: string; test: boolean }
  /** null = not known here (a renewal by link): the form asks for it */
  email: string | null
  /** charged now (0 = the change starts later) and every cycle from then on */
  payNow: number
  recurring: number
  sym: string
  cycleWord: string
  /** what is being bought — the body of create-subscription without the card */
  request: () => object
  error: string | null
  onError: (message: string | null) => void
  /** before the money moves: remember which flow this is, for the thank-you */
  onPaying: () => void
  onDone: () => void
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  // A PayMe form gives one token, so every new attempt gets new fields.
  const [attempt, setAttempt] = useState(0)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<'' | 'paying' | 'bank'>('')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [mail, setMail] = useState('')
  const [errs, setErrs] = useState<Partial<Record<FieldName | 'name' | 'phone' | 'mail', string>>>({})
  const [focused, setFocused] = useState<FieldName | null>(null)
  // The server's amounts, when they turned out different from the page's.
  const [updated, setUpdated] = useState<{ now: number; later: number } | null>(null)
  const instance = useRef<PaymeInstance | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => setUpdated(null), [payNow, recurring])

  useEffect(() => {
    let on = true
    setReady(false)
    setFailed(false)
    instance.current = null
    const setErr = (k: FieldName, m?: string) => setErrs((e) => ({ ...e, [k]: m }))
    void (async () => {
      try {
        const sdk = await loadSdk()
        const inst = await sdk.create(payme.publicKey, { testMode: payme.test, language: 'he', buyerIsPrivate: true })
        if (!on) return
        const fields = inst.hostedFields()
        await Promise.all(
          FIELDS.map((f) => {
            const box = document.getElementById(`${uid}-${f.name}`)
            if (box) box.innerHTML = ''
            const field = fields.create(f.name, {
              placeholder: f.placeholder,
              messages: { required: f.required, invalid: f.invalid },
              styles: {
                base: { color: '#f5efe6', 'font-size': '16px', '::placeholder': { color: '#6f6558' } },
              },
            })
            field.on('validity-changed', (e) => on && setErr(f.name, e.isValid || e.isEmpty ? undefined : f.invalid))
            field.on('focus', () => {
              if (!on) return
              setFocused(f.name)
              setErr(f.name) // being corrected now
            })
            field.on('blur', () => on && setFocused((x) => (x === f.name ? null : x)))
            return field.mount(`#${uid}-${f.name}`)
          }),
        )
        if (!on) return
        instance.current = inst
        setReady(true)
      } catch (err) {
        console.error('PayMe form failed', err)
        if (on) setFailed(true)
      }
    })()
    return () => {
      on = false
    }
  }, [payme.publicKey, payme.test, attempt, uid])

  const now = updated?.now ?? payNow
  const later = updated?.later ?? recurring

  async function pay() {
    const inst = instance.current
    const sdk = sdkOf()
    if (busy || !inst || !sdk) return
    const full = name.replace(/\s+/g, ' ').trim()
    const tel = phone.replace(/[\s()-]/g, '')
    const to = (email ?? mail).trim()
    const bad = {
      mail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) ? undefined : 'הזינו כתובת מייל תקינה',
      name: /^\S+ \S/.test(full) ? undefined : 'הזינו שם פרטי ושם משפחה',
      phone: /^(\+\d{8,15}|0\d{8,9})$/.test(tel) ? undefined : 'הזינו מספר טלפון תקין',
    }
    setErrs((e) => ({ ...e, ...bad }))
    const first = (['name', 'phone', 'mail'] as const).find((k) => bad[k])
    if (first) return document.getElementById(`${uid}-${first}`)?.focus()
    onError(null)
    setBusy('paying')
    const again = (message: string) => {
      if (!alive.current) return
      onError(message)
      setBusy('')
      setErrs({})
      setAttempt((n) => n + 1)
    }

    let token = ''
    let client = ''
    try {
      const space = full.indexOf(' ')
      const [t, c] = await Promise.all([
        inst.tokenize({
          payerFirstName: full.slice(0, space),
          payerLastName: full.slice(space + 1),
          payerEmail: to,
          payerPhone: tel,
          total: { label: 'Frameline', amount: { currency: 'ILS', value: (now || later).toFixed(2) } },
        }),
        sdk.clientData(payme.test),
      ])
      token = t.token
      client = c.hash
    } catch (e) {
      const f = e as { validationError?: boolean; errors?: Record<string, string>; message?: string }
      if (f.validationError && f.errors) {
        setErrs((x) => ({ ...x, ...Object.fromEntries(FIELDS.filter((k) => f.errors![k.name]).map((k) => [k.name, k.required])) }))
        setBusy('')
        return
      }
      console.error('PayMe tokenize failed', f.message)
      const ours = ourSide(e)
      if (ours) {
        void post('payme-trouble', { code: ours }).catch(() => {})
        return again('חברת הסליקה לא מקבלת כרגע את התשלום הזה, ולא חויבתם. זו לא טעות בפרטים שהקלדתם. אפשר לנסות כרטיס אחר, או לכתוב לנו.')
      }
      return again(
        hebrew(f.message) ? `${f.message.replace(/[.\s]+$/, '')}. לא חויבתם.` : 'הכרטיס לא התקבל, ולא חויבתם. בדקו את הפרטים ונסו שוב.',
      )
    }

    // The purchase's number: with it, sending twice is still one purchase.
    const id = crypto.randomUUID()
    const paymeId = `PM-${id.replace(/-/g, '').toUpperCase()}`
    onPaying()
    let answer: Answer | null = null
    try {
      const { json } = await post('create-subscription', {
        ...request(),
        card: { id, token, client, name: full, charge: now, recurring: later },
      })
      answer = json
    } catch {
      // The answer got lost; whether the charge was made is asked below.
    }
    if (answer?.changed && typeof answer.firstCharge === 'number' && typeof answer.recurring === 'number') {
      setUpdated({ now: answer.firstCharge, later: answer.recurring })
    }
    if (answer && !answer.ok) return again(hebrew(answer.error) ? answer.error : 'התשלום לא הושלם, ולא חויבתם. נסו שוב.')
    if (!answer || answer.state === 'pending') answer = await follow(paymeId, 20, () => alive.current)
    if (!alive.current) return
    if (answer?.state === 'done') return onDone()
    if (answer?.state === 'declined') return again(answer.error || 'הכרטיס נדחה, ולא חויבתם. אפשר לנסות כרטיס אחר.')
    if (answer?.state === 'challenge' && answer.redirectUrl) {
      setBusy('bank')
      try {
        window.sessionStorage.setItem(BACK_KEY, window.location.pathname + window.location.search)
      } catch {
        // storage off — going back leads to the start of the page
      }
      window.location.assign(answer.redirectUrl)
      return
    }
    again(UNKNOWN)
  }

  if (failed) {
    return (
      <div className="note err" role="alert">
        <TriangleAlert className="ic" aria-hidden />
        <span>
          טופס הכרטיס לא נטען. בדקו את החיבור לאינטרנט, ואם יש תוסף שחוסם פרסומות, כבו אותו בדף הזה.{' '}
          <button type="button" className="tlink" onClick={() => setAttempt((n) => n + 1)}>
            טעינה מחדש
          </button>
        </span>
      </div>
    )
  }

  const own = (key: 'name' | 'phone' | 'mail', label: string, value: string, set: (v: string) => void, attrs: object) => (
    <div className={`field cf-${key}`}>
      <label htmlFor={`${uid}-${key}`}>{label}</label>
      <input
        id={`${uid}-${key}`}
        className={`input${errs[key] ? ' bad' : ''}`}
        value={value}
        disabled={!!busy}
        aria-invalid={!!errs[key]}
        aria-describedby={errs[key] ? `${uid}-${key}-e` : undefined}
        onChange={(e) => {
          set(e.target.value)
          setErrs((x) => ({ ...x, [key]: undefined }))
        }}
        {...attrs}
      />
      {errs[key] && (
        <span className="err-msg" id={`${uid}-${key}-e`}>
          {errs[key]}
        </span>
      )}
    </div>
  )

  return (
    <div className="cardform" aria-busy={!!busy}>
      <div className="cf-grid">
        {own('name', 'שם פרטי ושם משפחה', name, setName, { autoComplete: 'cc-name', maxLength: 80 })}
        {own('phone', 'טלפון', phone, setPhone, { type: 'tel', dir: 'ltr', autoComplete: 'tel', maxLength: 20 })}
        {email === null &&
          own('mail', 'מייל לאישור התשלום', mail, setMail, { type: 'email', dir: 'ltr', autoComplete: 'email', maxLength: 120 })}
        {FIELDS.map((f) => (
          <div className={`field cf-${f.name}`} key={f.name}>
            <span className="lbl">{f.label}</span>
            <div
              className={`input cf-box${errs[f.name] ? ' bad' : ''}${focused === f.name ? ' on' : ''}`}
              dir="ltr"
            >
              <div id={`${uid}-${f.name}`} key={attempt} />
              {!ready && <span className="cf-wait" aria-hidden />}
            </div>
            {errs[f.name] && (
              <span className="err-msg" role="alert">
                {errs[f.name]}
              </span>
            )}
          </div>
        ))}
      </div>
      {error && (
        <div className="note err" role="alert">
          <TriangleAlert className="ic" aria-hidden />
          <span>{error}</span>
        </div>
      )}
      {updated && (
        <div className="note warn" role="status">
          <TriangleAlert className="ic" aria-hidden />
          <span>
            הסכום המעודכן: <Amt n={now} sym={sym} /> עכשיו, ואז <Amt n={later} sym={sym} /> כל {cycleWord}.
          </span>
        </div>
      )}
      <button type="button" className="btn btn-p btn-lg btn-block" disabled={!ready || !!busy} onClick={() => void pay()}>
        {busy ? (
          <>
            <span className="spin sm" aria-hidden />
            {busy === 'bank' ? 'עוברים לאישור מול הבנק…' : 'מבצעים את התשלום…'}
          </>
        ) : (
          <>
            <Lock className="ic" aria-hidden />
            {now > 0 ? (
              <span>
                תשלום <Amt n={now} sym={sym} />
              </span>
            ) : (
              'אישור הכרטיס, בלי תשלום עכשיו'
            )}
          </>
        )}
      </button>
      {busy && <p className="stay">אל תסגרו את הדף ואל תרעננו אותו.</p>}
    </div>
  )
}

/** Back from the bank's check: /buy?payme=<id>. */
export function PaymeReturn({ id, onDone }: { id: string; onDone: () => void }) {
  const [end, setEnd] = useState<{ text: string; retry: boolean } | null>(null)
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    let on = true
    void follow(id, 30, () => on, true).then((a) => {
      if (!on) return
      if (a?.state === 'done') done.current()
      else if (a?.state === 'declined') setEnd({ text: a.error || 'הבנק לא אישר את התשלום, ולא חויבתם.', retry: true })
      else setEnd({ text: UNKNOWN, retry: false })
    })
    return () => {
      on = false
    }
  }, [id])
  if (!end) {
    return (
      <div className="card ret" role="status">
        <span className="spin lg" aria-hidden />
        <h2 className="h3">בודקים את התשלום</h2>
        <p>זה לוקח כמה שניות. אל תסגרו את הדף.</p>
      </div>
    )
  }
  let back = '/buy'
  try {
    const v = window.sessionStorage.getItem(BACK_KEY)
    if (v && /^\/buy(\?|$)/.test(v) && !/[?&](payme|subscribed|cancelled)=/.test(v)) back = v
  } catch {
    // storage off
  }
  return (
    <div className="card ret" role="alert">
      <span className="ret-ic warn">
        <TriangleAlert className="ic" aria-hidden />
      </span>
      <h2 className="h3">{end.retry ? 'התשלום לא אושר' : 'התשלום עדיין בבדיקה'}</h2>
      <p>{end.text}</p>
      {end.retry && (
        <div className="actions">
          <a className="btn btn-p" href={back}>
            חזרה לתשלום
          </a>
        </div>
      )}
    </div>
  )
}
