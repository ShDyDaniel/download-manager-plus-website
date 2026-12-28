import { useEffect, useRef, useState, useCallback } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Marks } from '../components/live/Marks'
import { FlPage } from '../components/site/FlPage'
import { Gate } from '../components/site/Gate'
import '../styles/pages/account.css'
import { offerCredentialSave, redeemProductKey } from '../lib/webSession'
import { Loader2 } from 'lucide-react'
import {
  PAID_TIERS,
  TIER_LABEL,
  tierRank,
  normalizeTier,
  type Tier,
} from '../lib/tiers'
import { MyComputers } from '../components/account/MyComputers'
import { CancelSubscriptionModal } from '../components/account/CancelSubscriptionModal'

/**
 * /account — full account dashboard.
 *
 * Replaces the in-app "הפרופיל שלי" popup. The Electron app sends
 * the user here with a fresh Firebase ID token in the URL fragment
 * (`#t=<idToken>`); this page exchanges it for a session JWT via
 * /api/paypal?action=sso and renders:
 *
 *   - Profile card  email, plan badge, product key (last 8), valid
 *                   until, change-password trigger.
 *   - Subscription  active subscriptions w/ cycle, locked price,
 *                   status, next renewal, cancel button. Same data
 *                   the /manage page surfaces — /account is a
 *                   superset.
 *   - Billing       payments table (PayPal transaction history)
 *                   loaded on demand via /api/paypal?action=billing
 *                   -history. Avoids the upfront fetch cost when
 *                   the user just wants to peek at their profile.
 *
 * Token security:
 *   - The Firebase ID token arrives in the URL fragment (`#`),
 *     which the browser NEVER sends to servers in fetch requests.
 *   - First thing on mount: strip the fragment from the URL via
 *     history.replaceState so a back/forward navigation or a
 *     screenshot doesn't expose it.
 *   - Exchange for our session JWT immediately; the Firebase
 *     token's job ends within the first ~1s of page load.
 *
 * Direct-navigation fallback: if a user navigates here without an
 * SSO token (typed URL, bookmark, footer link), the page shows
 * the same email+password login form as /manage so they can still
 * get in.
 */

interface Subscription {
  key: string
  subscriptionId: string
  status: string
  expiresAt: string | null
  startedAt: string | null
  cancelledAt: string | null
  price: number | null
  currency: string
  planDays: number
  cycleLabel: string
  tier?: string
}

interface Profile {
  email: string
  plan: 'admin' | 'pro' | 'free'
  planLabel: string
  /** The real tier. Older backends don't send it — fall back to `plan`. */
  tier?: 'free' | 'basic' | 'pro' | 'ultra'
  /** Why the user has access. 'grant' and 'trial' have no PayPal subscription
   *  and no key behind them, so the subscription section has to explain them
   *  itself instead of reporting "no active plan". */
  accessSource?: 'paypal' | 'key' | 'grant' | 'trial' | 'admin' | 'beta' | 'none'
  keyLast8: string | null
  validUntil: string | null
  /** When the access ends, from whatever grants it. null on a paid tier means
   *  unlimited. Absent on older backends — fall back to `validUntil`. */
  accessUntil?: string | null
  hasActiveSubscription: boolean
  marketingOptIn: boolean
}

/** Does this profile currently have paid-level access, whatever its source? */
function profileHasAccess(p: Profile | null): boolean {
  if (!p) return false
  return p.tier ? p.tier !== 'free' : p.plan !== 'free'
}

interface SessionResponse {
  ok: boolean
  token?: string
  email?: string
  profile?: Profile
  subscriptions?: Subscription[]
  error?: string
}

interface BillingTransaction {
  subscriptionId: string
  transactionId: string
  status: string
  amountValue: string
  amountCurrency: string
  time: string
  payerEmail: string | null
}

interface BillingResponse {
  ok: boolean
  transactions?: BillingTransaction[]
  error?: string
}

function formatDate(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('he-IL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
}

function formatDateTime(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('he-IL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** sessionStorage key the AccountPage drops a "purchase context"
 *  into before navigating to /buy. BuyPage picks it up on mount,
 *  pre-fills the email field with the logged-in account's email,
 *  and sends the session token along with create-subscription so
 *  the webhook can auto-redeem the new key to this uid (instead
 *  of leaving it unredeemed until the user manually pastes the
 *  key inside the app). Same-origin sessionStorage avoids putting
 *  the session token in the URL where it could leak via referrer
 *  / history / screenshots. */
const PURCHASE_CONTEXT_KEY = 'dmplus.purchaseContext.v1'

/** sessionStorage key for the cross-page session token. Set after
 *  a successful login/SSO on /account OR a successful sign-in on
 *  /buy ("כבר יש לי מנוי"), so the user stays signed in across
 *  the whole site for the duration of the tab. sessionStorage
 *  (not localStorage) is the right choice — closing the tab
 *  invalidates everything, matching the "stay signed in until I
 *  close the tab" UX the user asked for. The token itself also
 *  has a server-side TTL (SESSION_TTL_SECONDS = 1h) so an
 *  abandoned-but-not-closed tab can't keep the session forever. */
const SESSION_TOKEN_KEY = 'dmplus.session.v1'

export default function AccountPage() {
  const navigate = useNavigate()
  // SSO-bootstrap state. `ssoState` distinguishes:
  //   - 'idle' before any work
  //   - 'exchanging' while we POST the Firebase token
  //   - 'success' got a session JWT back
  //   - 'failed' fall through to the login form
  //   - 'none' no token in URL → show login form straight away
  const [ssoState, setSsoState] = useState<
    'idle' | 'exchanging' | 'success' | 'failed' | 'none'
  >('idle')
  const [ssoError, setSsoError] = useState<string | null>(null)

  // Authenticated state
  const [token, setToken] = useState<string | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [subs, setSubs] = useState<Subscription[]>([])
  const [sessionEmail, setSessionEmail] = useState<string | null>(null)

  // Login form state (used when SSO not available)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [authing, setAuthing] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  // Cancel-subscription modal (the dialog itself owns its steps)
  const [pendingCancelId, setPendingCancelId] = useState<string | null>(null)

  // Reset-password state
  const [resetSending, setResetSending] = useState(false)
  const [resetSent, setResetSent] = useState(false)
  const [resetError, setResetError] = useState<string | null>(null)
  // Whether the login card is currently in "forgot password" mode
  // (showing just the email field + a "send reset link" button)
  // instead of the standard email+password login. Toggled by the
  // "שכחתי סיסמה" link under the login button. The email state is
  // shared with the login form so an address typed in one mode
  // pre-fills the other on toggle.
  const [forgotPasswordMode, setForgotPasswordMode] = useState(false)

  // Marketing opt-in toggle state. `marketingSaving` is true while
  // the PATCH is in flight so the toggle UI can show a spinner +
  // disable double-clicks. `marketingError` surfaces any failure
  // inline below the row.
  const [marketingSaving, setMarketingSaving] = useState(false)
  const [marketingError, setMarketingError] = useState<string | null>(null)

  // "Buy / renew" button state. The button takes two different
  // paths depending on whether the user already has a redeemed
  // key: renew flow (mint a renewToken + redirect to /buy?renew=…
  // → existing yellow renewal panel + webhook extends the same
  // key) vs. fresh-purchase flow (sessionStorage handoff so the
  // webhook auto-redeems a new key to this account).
  const [going, setGoing] = useState(false)
  const [goError, setGoError] = useState<string | null>(null)

  // Redeem-product-key flow (for users who have a key but no active
  // subscription — they can activate it on their account here).
  const [redeemOpen, setRedeemOpen] = useState(false)
  const [redeemKey, setRedeemKey] = useState('')
  const [redeeming, setRedeeming] = useState(false)
  const [redeemError, setRedeemError] = useState<string | null>(null)
  const [redeemDone, setRedeemDone] = useState(false)

  async function handleRedeem(e: React.FormEvent) {
    e.preventDefault()
    if (redeeming) return
    const key = redeemKey.trim()
    if (!key) {
      setRedeemError('הזן מפתח מוצר')
      return
    }
    setRedeeming(true)
    setRedeemError(null)
    const r = await redeemProductKey(key)
    setRedeeming(false)
    if (!r.ok) {
      setRedeemError(r.error)
      return
    }
    // Success — the account is now Pro. Reload so the dashboard
    // re-fetches entitlement and shows the active license.
    setRedeemDone(true)
    setTimeout(() => window.location.reload(), 1200)
  }

  // "Switch plan" (שינוי תוכנית) state. Same renewToken-based flow
  // as the renew button, but redirects to /buy with a `switchTo`
  // hint so BuyPage knows to (a) show the plan-switch banner
  // instead of the renewal banner and (b) lock the current plan
  // card with a "המנוי הנוכחי" badge so the user can only pick the
  // OTHER plan. Tracked per-subscription-id so multi-sub accounts
  // (theoretical — we don't show multi-sub UI today but the data
  // model supports it) can each spin independently.
  const [switchingSubId, setSwitchingSubId] = useState<string | null>(null)
  const [switchError, setSwitchError] = useState<string | null>(null)

  // Billing state (lazy)
  const [billingOpen, setBillingOpen] = useState(false)
  const [billingLoading, setBillingLoading] = useState(false)
  const [billingError, setBillingError] = useState<string | null>(null)
  const [transactions, setTransactions] = useState<BillingTransaction[] | null>(null)

  /** On mount: bootstrap a session from one of three sources, in
   *  priority order:
   *    1. URL fragment `#t=<idToken>` — SSO handoff from the
   *       desktop app. Highest priority because a fresh Firebase
   *       ID token in the URL signals "the desktop user JUST asked
   *       to be logged in on the web."
   *    2. sessionStorage `dmplus.session.v1` — a session token
   *       saved from a previous login (on /account or /buy) in
   *       this tab. Lets users navigate the site without
   *       re-authenticating on every page.
   *    3. Neither → set ssoState 'none' so the login form renders.
   */
  useEffect(() => {
    if (typeof window === 'undefined') return
    const fragment = window.location.hash
    const match = fragment.match(/[#&]t=([^&]+)/)

    // ── Path 1: SSO from desktop (#t=... fragment) ──
    if (!match) {
      // Path 2: sessionStorage-restored session. Tried only when
      // there's no fresh ID token in the URL — the desktop
      // handoff should always win because it carries newer auth
      // intent (user JUST clicked "go to website" inside the app).
      const stored = window.sessionStorage.getItem(SESSION_TOKEN_KEY)
      if (stored) {
        setSsoState('exchanging')
        void (async () => {
          try {
            const r = await fetch('/api/paypal?action=restore-session', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: stored }),
            })
            const json = (await r.json()) as SessionResponse
            if (!r.ok || !json.ok || !json.token) {
              // Token is expired / tampered / server rejected it.
              // Clear it and fall through to login form. We don't
              // show an error — the user didn't actively do
              // anything, they just opened the page.
              window.sessionStorage.removeItem(SESSION_TOKEN_KEY)
              setSsoState('none')
              return
            }
            setToken(json.token)
            setSessionEmail(json.email || null)
            setProfile(json.profile || null)
            setSubs(json.subscriptions ?? [])
            // Refresh the stored token in case the server rotated
            // it (e.g. extended expiry on use). Right now restore
            // returns the same token but this future-proofs.
            window.sessionStorage.setItem(SESSION_TOKEN_KEY, json.token)
            setSsoState('success')
          } catch {
            // Network blip — fall through to login form, leave
            // the stored token alone so a retry can use it.
            setSsoState('none')
          }
        })()
        return
      }
      setSsoState('none')
      return
    }
    const idToken = decodeURIComponent(match[1])
    // Strip the token from the URL immediately — back/forward nav
    // shouldn't expose it, and screenshots / browser history
    // shouldn't capture it. replaceState preserves the user's
    // current URL minus the fragment.
    try {
      const cleanUrl =
        window.location.pathname +
        window.location.search +
        (window.location.hash.replace(/[#&]t=[^&]+/, '').replace(/^#$/, '') || '')
      window.history.replaceState(null, '', cleanUrl)
    } catch {
      // history.replaceState can throw in some sandboxed environments;
      // if it does we still proceed with SSO — the token is short-
      // lived and gets used immediately.
    }

    setSsoState('exchanging')
    void (async () => {
      try {
        const r = await fetch('/api/paypal?action=sso', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken }),
        })
        const json = (await r.json()) as SessionResponse
        if (!r.ok || !json.ok || !json.token) {
          setSsoError(json.error || 'התחברות אוטומטית נכשלה')
          setSsoState('failed')
          return
        }
        setToken(json.token)
        setSessionEmail(json.email || null)
        setProfile(json.profile || null)
        // Persist for cross-page sharing within the tab — same
        // treatment as the password-login and BuyPage signin
        // paths below.
        try {
          window.sessionStorage.setItem(SESSION_TOKEN_KEY, json.token)
        } catch {
          // sessionStorage disabled — session still works for this
          // page load, just won't carry across navigation.
        }
        setSubs(json.subscriptions ?? [])
        setSsoState('success')
      } catch (err) {
        setSsoError(err instanceof Error ? err.message : 'שגיאת רשת')
        setSsoState('failed')
      }
    })()
  }, [])

  /** Login form submit — email + password fallback. */
  // Ref to the login <form>. Passed to PasswordCredential so
  // Chrome detects a real submission (vs the object-literal form
  // we tried first, which silently stored without ever surfacing
  // the save bubble).
  const loginFormRef = useRef<HTMLFormElement>(null)

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    const cleanEmail = email.trim().toLowerCase()
    if (!cleanEmail || !password) {
      setAuthError('הזן אימייל וסיסמה')
      return
    }
    setAuthing(true)
    setAuthError(null)
    try {
      const r = await fetch('/api/paypal?action=session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, password }),
      })
      const json = (await r.json()) as SessionResponse
      if (!r.ok || !json.ok || !json.token) {
        setAuthError(json.error || 'התחברות נכשלה')
        return
      }
      setToken(json.token)
      setSessionEmail(json.email || cleanEmail)
      setProfile(json.profile || null)
      setSubs(json.subscriptions ?? [])
      // Persist for cross-page sharing within the tab. The next
      // navigation (e.g. clicking "החשבון שלי" from another page)
      // will rehydrate via restore-session instead of asking for
      // the password again.
      try {
        window.sessionStorage.setItem(SESSION_TOKEN_KEY, json.token)
      } catch {
        // sessionStorage disabled — degrade gracefully.
      }
      // Hand off to the shared helper in webSession.ts so both
      // /account and /revisions share one implementation. Must
      // happen BEFORE setPassword('') so the form's password input
      // still has a value when PasswordCredential reads it.
      await offerCredentialSave(loginFormRef.current)
      setPassword('')
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'שגיאת רשת. נסה שוב.')
    } finally {
      setAuthing(false)
    }
  }

  async function refreshStatus() {
    if (!token) return
    try {
      const r = await fetch('/api/paypal?action=status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const json = (await r.json()) as SessionResponse
      if (json.ok && json.subscriptions) setSubs(json.subscriptions)
    } catch {
      // Silent; the user already has stale-but-usable data.
    }
  }

  /**
   * Send a password-reset email.
   *
   * Two callers:
   *   1. Authenticated dashboard ("שינוי סיסמה" inside the account
   *      card) — uses sessionEmail / profile.email.
   *   2. Unauthenticated login form ("שכחתי סיסמה" link under the
   *      submit button) — passes the typed email via `overrideEmail`
   *      because there's no session yet.
   *
   * Backend `/api/reset-password` returns 200 either way (it
   * deliberately doesn't leak whether the email exists, to prevent
   * account enumeration), so a "sent" state in our UI just means
   * "we tried" — not "the email definitely exists".
   */
  async function handleSendResetEmail(overrideEmail?: string) {
    const target = overrideEmail || sessionEmail || profile?.email
    if (!target) {
      setResetError('הזן את כתובת המייל קודם')
      return
    }
    setResetSending(true)
    setResetError(null)
    try {
      const r = await fetch('/api/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: target }),
      })
      if (!r.ok) {
        const j = (await r.json().catch(() => ({}))) as { error?: string }
        throw new Error(j.error || `HTTP ${r.status}`)
      }
      setResetSent(true)
    } catch (err) {
      setResetError(err instanceof Error ? err.message : 'שגיאת רשת')
    } finally {
      setResetSending(false)
    }
  }

  async function handleMarketingToggle(next: boolean) {
    if (!token || !profile) return
    // Optimistic update — flip the UI immediately so the toggle
    // feels snappy. Roll back if the backend rejects.
    const prev = profile.marketingOptIn
    setProfile({ ...profile, marketingOptIn: next })
    setMarketingSaving(true)
    setMarketingError(null)
    try {
      const r = await fetch('/api/paypal?action=update-marketing-opt-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, optIn: next }),
      })
      const json = (await r.json()) as { ok: boolean; error?: string }
      if (!r.ok || !json.ok) {
        throw new Error(json.error || 'עדכון העדפת ההתראות נכשל')
      }
    } catch (err) {
      setMarketingError(err instanceof Error ? err.message : 'שגיאת רשת')
      // Roll back the optimistic flip.
      setProfile({ ...profile, marketingOptIn: prev })
    } finally {
      setMarketingSaving(false)
    }
  }

  async function handleGoBuy() {
    if (going) return
    setGoing(true)
    setGoError(null)
    try {
      // Path A: user has an existing key — renew it. Mint a
      // renewToken server-side, then redirect to /buy?renew=…
      // which lights up the existing yellow "חידוש מנוי קיים"
      // panel. The webhook will EXTEND this key rather than
      // create a new one.
      if (profile?.keyLast8 && token) {
        const r = await fetch('/api/paypal?action=mint-renew-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        })
        const json = (await r.json()) as {
          ok: boolean
          renewToken?: string
          error?: string
        }
        if (!r.ok || !json.ok || !json.renewToken) {
          throw new Error(json.error || 'יצירת לינק חידוש נכשלה')
        }
        navigate(`/buy?renew=${encodeURIComponent(json.renewToken)}`)
        return
      }

      // Path B: user has no existing key — this is a fresh
      // purchase. Use the sessionStorage handoff so the webhook
      // can auto-redeem the brand-new key to this account.
      if (typeof window !== 'undefined' && token) {
        try {
          window.sessionStorage.setItem(
            PURCHASE_CONTEXT_KEY,
            JSON.stringify({
              sessionToken: token,
              email: profile?.email || sessionEmail || '',
              hasExpiredKey: false,
            }),
          )
        } catch {
          // sessionStorage off — proceed as guest. The buyer
          // will still need to manually redeem in the app.
        }
      }
      navigate('/buy')
    } catch (err) {
      setGoError(err instanceof Error ? err.message : 'שגיאה')
    } finally {
      setGoing(false)
    }
  }

  /**
   * Switch from the current plan to the opposite one.
   *
   * Same mechanism as handleGoBuy's renew path — mints a
   * renewToken so the webhook will EXTEND the existing key rather
   * than create a new one — but with two differences:
   *   1. We pass `switchTo=<opposite-plan>` so BuyPage knows to
   *      show the plan-switch banner and lock the current plan
   *      with a "המנוי הנוכחי" badge.
   *   2. The backend's renewal branch will detect the planDays
   *      change, cancel the old PayPal sub, and fire the
   *      sendPlanSwitchEmail variant (the "you switched to X"
   *      email) instead of the generic welcome email.
   *
   * The `currentPlanDays` argument is read from the subscription
   * card the button lives in; we compute the opposite here so the
   * UI doesn't need to know about the 30/365 magic numbers in two
   * places.
   */
  async function handleSwitchPlan(
    subscriptionId: string,
    currentPlanDays: number,
  ) {
    if (switchingSubId) return
    if (!token) return
    setSwitchingSubId(subscriptionId)
    setSwitchError(null)
    const switchTo = currentPlanDays === 30 ? 'yearly' : 'monthly'
    try {
      const r = await fetch('/api/paypal?action=mint-renew-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const json = (await r.json()) as {
        ok: boolean
        renewToken?: string
        error?: string
      }
      if (!r.ok || !json.ok || !json.renewToken) {
        throw new Error(json.error || 'יצירת לינק שינוי תוכנית נכשלה')
      }
      navigate(
        `/buy?renew=${encodeURIComponent(json.renewToken)}&switchTo=${switchTo}`,
      )
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : 'שגיאה')
      setSwitchingSubId(null)
    }
  }

  /** Change the subscription TIER (Basic/Pro/Ultra). Mints a renewToken and
   *  sends the buyer to /buy?renew=…&tier=<target>, where an upgrade is priced
   *  as the prorated difference (immediate) and a downgrade is scheduled for
   *  the end of the paid period. */
  async function handleChangeTier(subscriptionId: string, targetTier: string) {
    if (switchingSubId) return
    if (!token) return
    setSwitchingSubId(subscriptionId)
    setSwitchError(null)
    try {
      const r = await fetch('/api/paypal?action=mint-renew-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const json = (await r.json()) as { ok: boolean; renewToken?: string; error?: string }
      if (!r.ok || !json.ok || !json.renewToken) {
        throw new Error(json.error || 'יצירת לינק שינוי מסלול נכשלה')
      }
      navigate(`/buy?renew=${encodeURIComponent(json.renewToken)}&tier=${targetTier}`)
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : 'שגיאה')
      setSwitchingSubId(null)
    }
  }

  const loadBilling = useCallback(async () => {
    if (!token) return
    setBillingLoading(true)
    setBillingError(null)
    try {
      const r = await fetch('/api/paypal?action=billing-history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const json = (await r.json()) as BillingResponse
      if (!r.ok || !json.ok) {
        setBillingError(json.error || 'טעינת היסטוריית התשלומים נכשלה')
        return
      }
      setTransactions(json.transactions ?? [])
    } catch (err) {
      setBillingError(err instanceof Error ? err.message : 'שגיאת רשת')
    } finally {
      setBillingLoading(false)
    }
  }, [token])

  function toggleBilling() {
    const next = !billingOpen
    setBillingOpen(next)
    if (next && transactions === null) void loadBilling()
  }

  function signOut() {
    setToken(null)
    setProfile(null)
    setSubs([])
    setSessionEmail(null)
    setEmail('')
    setPassword('')
    setTransactions(null)
    setBillingOpen(false)
    setSsoState('none')
    // Clear the cross-page persisted token so other pages (and a
    // future revisit to /account in this tab) don't auto-restore
    // the session. Belt-and-suspenders try/catch in case
    // sessionStorage is disabled — failure here is harmless.
    try {
      window.sessionStorage.removeItem(SESSION_TOKEN_KEY)
    } catch {
      // ignored
    }
  }

  return (
    <>
    <FlPage name="account" title="החשבון שלי">
      {ssoState === 'exchanging' ? (
        /* ── SSO bootstrap in progress ── */
        <Gate marks>
<div className="dialog">
          <div className="wait" role="status">
            <Loader2 className="ic spin" aria-hidden />
            מתחברים לחשבון שלכם…
          </div>
        </div>
</Gate>
      ) : !token && forgotPasswordMode ? (
        /* ── Forgot-password mode ── *
         *
         * Replaces the login form entirely while the user resets
         * their password. The email state is shared, so an address
         * typed in one mode pre-fills the other on toggle.
         */
        <Gate marks>
<div className="dialog">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const cleanEmail = email.trim().toLowerCase()
              if (!cleanEmail) {
                setResetError('הזינו את כתובת המייל שלכם')
                return
              }
              setResetError(null)
              void handleSendResetEmail(cleanEmail)
            }}
            className="form"
          >
            <h1>איפוס סיסמה</h1>
            {resetSent ? (
              // ── Sent-success view ──
              // Hedged copy ("if the account exists") matches the
              // backend's deliberate non-enumeration response: the
              // API returns 200 for unknown emails too, so we
              // can't promise an email was actually sent.
              <>
                <p className="note ok" role="status">
                  <span>
                    אם החשבון קיים, נשלח אליו מייל לאיפוס הסיסמה
                    {email && (
                      <>
                        {' '}לכתובת <bdi>{email.trim()}</bdi>
                      </>
                    )}
                    . כדאי לבדוק גם בספאם.
                  </span>
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setForgotPasswordMode(false)
                    setResetSent(false)
                    setResetError(null)
                  }}
                  className="btn btn-s btn-block"
                >
                  חזרה להתחברות
                </button>
              </>
            ) : (
              // ── Email-entry view ──
              <>
                <p className="say">הזינו את האימייל שאיתו נרשמתם, ונשלח אליו קישור לאיפוס הסיסמה.</p>
                <Field
                  label="אימייל"
                  type="email"
                  value={email}
                  onChange={setEmail}
                  autoComplete="email"
                  disabled={resetSending}
                  autoFocus
                />
                {resetError && <Problem>{resetError}</Problem>}
                <button type="submit" disabled={resetSending} className="btn btn-p btn-block">
                  {resetSending && <Loader2 className="ic spin" aria-hidden />}
                  שליחת קישור איפוס
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setForgotPasswordMode(false)
                    setResetError(null)
                  }}
                  className="link quiet"
                >
                  חזרה להתחברות
                </button>
              </>
            )}
          </form>
        </div>
</Gate>
      ) : !token ? (
        /* ── Login form (SSO failed or never present) ── */
        <Gate marks>
<div className="dialog">
          <form
            ref={loginFormRef}
            onSubmit={handleLogin}
            // method + action point at the real session endpoint.
            // We intercept with onSubmit + fetch so this never
            // actually POSTs, but pointing action at a real URL
            // (not "#") completes the "this is a real login form"
            // picture Chrome's save-password heuristic walks.
            method="post"
            action="/api/paypal?action=session"
            className="form"
          >
            <h1>החשבון שלי</h1>
            <p className="say">מתחברים עם אותם פרטים שאיתם נכנסים לתוכנה.</p>
            {ssoState === 'failed' && ssoError && (
              <Problem>{`ההתחברות האוטומטית נכשלה (${ssoError}). התחברו עם סיסמה.`}</Problem>
            )}
            <Field
              label="אימייל"
              type="email"
              value={email}
              onChange={setEmail}
              autoComplete="username email"
              name="email"
              disabled={authing}
            />
            <Field
              label="סיסמה"
              type="password"
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
              name="password"
              disabled={authing}
            />
            {authError && <Problem>{authError}</Problem>}
            <button type="submit" disabled={authing} className="btn btn-p btn-block">
              {authing && <Loader2 className="ic spin" aria-hidden />}
              התחברות
            </button>
            {/* "שכחתי סיסמה" stays on this page; "יצירת חשבון חדש" goes to
                /revisions, which has the two-step signup. `?mode=signup`
                opens the signup form itself. The session made there is
                shared with this page through sessionStorage. */}
            <div className="between">
              <Link to="/revisions?mode=signup" className="link quiet">
                יצירת חשבון חדש
              </Link>
              <button
                type="button"
                onClick={() => {
                  setAuthError(null)
                  setResetError(null)
                  setResetSent(false)
                  setForgotPasswordMode(true)
                }}
                disabled={authing}
                className="link quiet"
              >
                שכחתי סיסמה
              </button>
            </div>
          </form>
        </div>
</Gate>
      ) : (
        /* ── Authenticated dashboard ── */
        <>
        <Marks />
        <div className="wrap area">
          <header>
            <div>
              <h1>החשבון שלי</h1>
              <p>
                <bdi dir="ltr">{profile?.email || sessionEmail || '—'}</bdi>
              </p>
            </div>
            <button type="button" onClick={signOut} className="btn btn-s">
              התנתקות
            </button>
          </header>
          <div className="ground">

          {/* Subscriptions */}
          <section>
            <h2>המנוי</h2>
            {subs.length === 0 ? (
              <div>
                {/* "No subscriptions" here means "no PayPal subscription
                    record" — which is NOT the same as having no plan. A plan
                    set from the admin panel, a granted key and a trial all
                    land here with real, working access, and flatly telling
                    those users they have nothing contradicts the app they're
                    signed into. */}
                {profileHasAccess(profile) ? (
                  <GrantedPlanNotice profile={profile!} />
                ) : (
                  <p className="big">אין לכם מנוי פעיל כרגע.</p>
                )}
                {goError && <Problem>{goError}</Problem>}
                <div className="actions">
                  <button type="button" disabled={going} onClick={() => void handleGoBuy()} className="btn btn-p">
                    {going && <Loader2 className="ic spin" aria-hidden />}
                    {profile?.keyLast8 ? 'חידוש המנוי שלי' : 'לקניית רישיון'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRedeemOpen((o) => !o)
                      setRedeemError(null)
                    }}
                    className="btn btn-s"
                  >
                    מימוש מפתח מוצר
                  </button>
                </div>
                {redeemDone ? (
                  <p className="done" role="status">
                    המפתח הופעל. מרעננים את החשבון…
                  </p>
                ) : (
                  redeemOpen && (
                    <form onSubmit={handleRedeem} className="form redeem">
                      <Field
                        label="מפתח מוצר"
                        value={redeemKey}
                        onChange={(v) => setRedeemKey(v.toUpperCase())}
                        placeholder="XXXX-XXXX-XXXX-XXXX"
                        autoFocus
                      />
                      {redeemError && <Problem>{redeemError}</Problem>}
                      <button type="submit" disabled={redeeming} className="btn btn-p">
                        {redeeming && <Loader2 className="ic spin" aria-hidden />}
                        הפעלת מפתח
                      </button>
                    </form>
                  )
                )}
              </div>
            ) : (
              <ul className="subs">
                {subs.map((s) => (
                  <SubscriptionCard
                    key={s.subscriptionId}
                    sub={s}
                    onCancel={() => setPendingCancelId(s.subscriptionId)}
                    onSwitchPlan={() => void handleSwitchPlan(s.subscriptionId, s.planDays)}
                    onChangeTier={(t) => void handleChangeTier(s.subscriptionId, t)}
                    switchingThisSub={switchingSubId === s.subscriptionId}
                    switchError={switchingSubId === null && switchError ? switchError : null}
                  />
                ))}
              </ul>
            )}
          </section>

          {/* Profile */}
          <section>
            <h2>הפרטים</h2>
            <div className="rows">
              <ProfileRow label="תוכנית">
                <PlanBadge plan={profile?.plan || 'free'} label={profile?.planLabel || 'חינם'} />
              </ProfileRow>
              <ValidityRow profile={profile ?? null} />
              <ProfileRow label="מפתח מוצר">
                {profile?.keyLast8 ? (
                  <bdi dir="ltr" className="mono">
                    …{profile.keyLast8}
                  </bdi>
                ) : (
                  <span className="muted">לא מומש מפתח</span>
                )}
              </ProfileRow>
              {/* Marketing opt-in. Optimistic: updates at once, and goes back
                  if the server refuses. */}
              <ProfileRow label="התראות במייל" about="הצעות, מבצעים ועדכוני מוצר">
                <MarketingToggle
                  enabled={profile?.marketingOptIn ?? false}
                  saving={marketingSaving}
                  onChange={(v) => void handleMarketingToggle(v)}
                />
              </ProfileRow>
              {marketingError && <Problem>{marketingError}</Problem>}
              {/* Change password */}
              <ProfileRow label="סיסמה" about={resetSent ? undefined : 'נשלח למייל שלכם קישור להחלפה'}>
                {resetSent ? (
                  <span className="done" role="status">
                    הקישור נשלח. כדאי לבדוק גם בספאם.
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={resetSending}
                    // Wrap in arrow so the MouseEvent React passes
                    // doesn't get coerced into the new optional
                    // `overrideEmail` string parameter.
                    onClick={() => void handleSendResetEmail()}
                    className="btn btn-s btn-sm"
                  >
                    {resetSending && <Loader2 className="ic spin" aria-hidden />}
                    החלפת סיסמה
                  </button>
                )}
              </ProfileRow>
              {resetError && <Problem>{resetError}</Problem>}
            </div>
          </section>

          {/* Computers signed in to this account */}
          {token && <MyComputers token={token} />}

          {/* Billing history (collapsed by default) */}
          <section>
            <h2>תשלומים</h2>
            <div>
              <button type="button" onClick={toggleBilling} aria-expanded={billingOpen} className="btn btn-s">
                {billingOpen ? 'הסתרת התשלומים' : 'הצגת כל התשלומים'}
              </button>
              {billingOpen && (
                <div className="bills">
                  {billingLoading ? (
                    <div className="wait" role="status">
                      <Loader2 className="ic spin" aria-hidden />
                      טוענים את התשלומים…
                    </div>
                  ) : billingError ? (
                    <Problem>
                      {billingError}{' '}
                      <button type="button" onClick={() => void loadBilling()} className="link">
                        לנסות שוב
                      </button>
                    </Problem>
                  ) : transactions && transactions.length > 0 ? (
                    <>
                      <div className="table-wrap">
                        <table className="tbl">
                          <thead>
                            <tr>
                              <th>תאריך</th>
                              <th>סכום</th>
                              <th>מצב</th>
                              <th>מס׳ עסקה</th>
                            </tr>
                          </thead>
                          <tbody>
                            {transactions.map((t) => (
                              <tr key={t.transactionId}>
                                <td>{formatDateTime(t.time)}</td>
                                <td>
                                  <bdi dir="ltr">
                                    {t.amountValue} {t.amountCurrency}
                                  </bdi>
                                </td>
                                <td>
                                  <TxStatusBadge status={t.status} />
                                </td>
                                <td title={t.transactionId}>
                                  <bdi dir="ltr">{t.transactionId.slice(-10)}</bdi>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <p className="muted between">
                        הנתונים מגיעים ישירות מחברת הסליקה.
                        <button type="button" onClick={() => void loadBilling()} className="link quiet">
                          רענון
                        </button>
                      </p>
                    </>
                  ) : (
                    <p className="muted">אין עדיין תשלומים להציג.</p>
                  )}
                </div>
              )}
            </div>
          </section>
          </div>
        </div>
        </>
      )}
    </FlPage>
      {/* Cancel-subscription dialog: shows exactly what cancelling means
          (refund, fee, when access ends) before anything happens. */}
      {pendingCancelId && token && (
        <CancelSubscriptionModal
          token={token}
          subscriptionId={pendingCancelId}
          onClose={() => setPendingCancelId(null)}
          onCancelled={() => void refreshStatus()}
        />
      )}
    </>
  )
}

function Field({ label, onChange, ...input }: { label: string; onChange: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange'>) {
  return (
    <label className="field">
      <span className="lbl">{label}</span>
      <input className="input" dir="ltr" required onChange={(e) => onChange(e.target.value)} {...input} />
    </label>
  )
}

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <div className="note err" role="alert">
      <div>{children}</div>
    </div>
  )
}

function ProfileRow({ label, about, children }: { label: string; about?: string; children: React.ReactNode }) {
  return (
    <div className="row">
      <div>
        {label}
        {about && <small>{about}</small>}
      </div>
      <div>{children}</div>
    </div>
  )
}

/**
 * "בתוקף עד" row with state-aware rendering. Four cases:
 *   1. Admin           → "ללא הגבלה" (admins don't expire)
 *   2. No key at all   → "—" (user never redeemed)
 *   3. Key expired     → "פג תוקף", in the colour of a fault
 *   4. Key valid       → the date
 */
function ValidityRow({ profile }: { profile: Profile | null }) {
  const isAdmin = profile?.plan === 'admin'
  // The end of the ACCESS, not of the product key. They differ whenever the
  // plan wasn't bought: an admin grant has no end date, and a trial's end
  // lives on the account. Older backends only send `validUntil`.
  const validUntil = profile?.accessUntil ?? profile?.validUntil ?? null
  const expired = validUntil ? Date.parse(validUntil) <= Date.now() : false
  return (
    <ProfileRow label="בתוקף עד">
      {isAdmin || (!validUntil && profileHasAccess(profile)) ? (
        // A plan set from the admin panel lives on the account, not on a product
        // key, so there is no expiry date to print — but the access is real. "—"
        // read as "nothing here", which is how an Ultra user ended up looking free.
        'ללא הגבלה'
      ) : !validUntil ? (
        <span className="muted">—</span>
      ) : expired ? (
        <b className="bad">פג תוקף ({formatDate(validUntil)})</b>
      ) : (
        formatDate(validUntil)
      )}
    </ProfileRow>
  )
}

/**
 * Explains a plan that has no PayPal subscription behind it.
 *
 * Access can be granted four ways that never create a subscription record:
 * an admin setting the plan on the account, an admin-granted product key, an
 * approved trial, and open beta. All four used to render as "אין לך מנוי פעיל
 * כרגע" while the app itself showed the plan working — so the two halves of
 * the product disagreed about what the user had paid for.
 */
function GrantedPlanNotice({ profile }: { profile: Profile }) {
  const tier = profile.tier ?? 'pro'
  const label = TIER_LABEL[normalizeTier(tier)]
  const until = profile.accessUntil ?? profile.validUntil ?? null

  const detail = ((): string => {
    switch (profile.accessSource) {
      case 'admin':
        return 'חשבון ניהול, גישה מלאה לכל התכונות.'
      case 'beta':
        return 'גרסת בטא, כל התכונות פתוחות לכולם בתקופה הזו.'
      case 'grant':
        return 'המנוי הוענק לכם על ידי ההנהלה, ללא חיוב ובלי תאריך סיום.'
      case 'trial':
        return until
          ? `תקופת התנסות, בתוקף עד ${formatDate(until)}.`
          : 'תקופת התנסות פעילה.'
      case 'key':
        return until
          ? `הופעל באמצעות מפתח מוצר, בתוקף עד ${formatDate(until)}.`
          : 'הופעל באמצעות מפתח מוצר.'
      default:
        return until ? `בתוקף עד ${formatDate(until)}.` : 'המנוי פעיל.'
    }
  })()

  return (
    <div>
      <p className="big">מנוי {label} פעיל</p>
      <p>{detail}</p>
      <p className="muted">אין כאן חיוב תקופתי לניהול. כל התכונות של המסלול זמינות בתוכנה.</p>
    </div>
  )
}

function PlanBadge({ plan, label }: { plan: Profile['plan']; label: string }) {
  // `plan` still only distinguishes admin / paid / free; the LABEL carries the
  // real tier name, so an Ultra user reads "Ultra" here rather than "Pro".
  return <b className={plan === 'free' ? undefined : 'good'}>{label}</b>
}

function SubscriptionCard({
  sub,
  onCancel,
  onSwitchPlan,
  onChangeTier,
  switchingThisSub,
  switchError,
}: {
  sub: Subscription
  onCancel: () => void
  onSwitchPlan: () => void
  /** Navigate to the tier-change flow for a specific target tier. Upgrade =
   *  immediate + prorated difference; downgrade = scheduled to period end. */
  onChangeTier: (targetTier: Tier) => void
  /** True while we're minting the renewToken + navigating for THIS
   *  card's subscription. Used to disable the link + show a spinner
   *  in place of the label so the user knows something's happening. */
  switchingThisSub: boolean
  /** Error from the most recent switch attempt — surfaced below the
   *  status row when present. */
  switchError: string | null
}) {
  // Backend normalizes status to UPPERCASE before sending — we
  // can rely on exact-match checks here. Defensive .toUpperCase()
  // anyway in case an older client hits a freshly-deployed
  // backend response that already arrived during deploy.
  const status = (sub.status || '').toUpperCase()
  const isActive = status === 'ACTIVE'
  const isCancelled = status === 'CANCELLED' || sub.cancelledAt
  const isPastDue = status === 'PAST_DUE'
  const isSuspended = status === 'SUSPENDED'
  // Ended = nothing left to switch FROM, so offer a way back in instead.
  // Deliberately NOT past-due or suspended: those are a live subscription
  // with a payment still owed, and starting a fresh one on top would bill
  // the buyer twice. Their fix is the payment method, not a renewal.
  const isEnded = !!isCancelled || status === 'EXPIRED'
  const statusLabel = isCancelled
    ? 'בוטל'
    : isActive
      ? 'פעיל'
      : isPastDue
        ? 'בעיית חיוב'
        : isSuspended
          ? 'מושעה'
          : status === 'EXPIRED'
            ? 'פג תוקף'
            : status || 'לא ידוע'
  const statusColor = isCancelled ? 'muted' : isActive ? 'good' : isPastDue || isSuspended ? 'bad' : 'warm'

  // The "שינוי תוכנית" affordance only makes sense while the
  // subscription is ACTIVE. An ended one gets "חידוש המנוי" instead —
  // the page's other renewal button renders only when there are NO
  // subscriptions at all, so a cancelled card used to offer no way back.
  const canSwitch = isActive && !isCancelled

  // Current tier of this subscription (falls back to "pro" for legacy
  // subscriptions minted before tiers existed — those were all Pro).
  const currentTier: Tier = sub.tier ? normalizeTier(sub.tier) : 'pro'
  // Offer every OTHER paid tier as a switch target while the sub is active.
  const tierTargets = canSwitch
    ? PAID_TIERS.filter((t) => t !== currentTier)
    : []

  return (
    <li>
      <div className="between top">
        <div>
          <p className="big">
            מסלול {TIER_LABEL[currentTier]} <small>{sub.cycleLabel}</small>
          </p>
          <p>
            {sub.price !== null
              ? `${sub.currency === 'ILS' ? '₪' : `${sub.currency} `}${sub.price} ${sub.cycleLabel === 'שנתי' ? 'לשנה' : 'לחודש'}`
              : '—'}
          </p>
        </div>
        <b className={statusColor}>{statusLabel}</b>
      </div>

      {switchError && <Problem>{switchError}</Problem>}

      <div className="rows">
        <ProfileRow label="התחיל ב־">{formatDate(sub.startedAt)}</ProfileRow>
        {/* The tense has to follow the date. "מסתיים ב-" beside a date
            that has already gone by reads as if the plan were still
            running. An active plan whose renewal date has passed is a
            payment still being retried — it hasn't ended, so it gets its
            own wording rather than "הסתיים". */}
        <ProfileRow
          label={(() => {
            const t = Date.parse(String(sub.expiresAt ?? ''))
            const past = Number.isFinite(t) && t < Date.now()
            if (isCancelled) return past ? 'הסתיים ב־' : 'מסתיים ב־'
            return past ? 'היה אמור להתחדש ב־' : 'מתחדש ב־'
          })()}
        >
          {formatDate(sub.expiresAt)}
        </ProfileRow>
      </div>

      <div className="actions">
        {isEnded && (
          <button
            type="button"
            // Renews at the SAME tier the plan ended on, so a lapsed Pro
            // buyer isn't dropped onto some other default plan. Runs
            // through the renewal token: the existing key is extended,
            // not a second one minted.
            onClick={() => onChangeTier(currentTier)}
            disabled={switchingThisSub}
            className="btn btn-p"
          >
            {switchingThisSub ? 'טוען…' : 'חידוש המנוי'}
          </button>
        )}
        {canSwitch && (
          <button type="button" onClick={onSwitchPlan} disabled={switchingThisSub} className="btn btn-s">
            {switchingThisSub ? 'טוען…' : sub.planDays === 30 ? 'מעבר לתשלום שנתי' : 'מעבר לתשלום חודשי'}
          </button>
        )}
        {tierTargets.map((t) => {
          const isUpgrade = tierRank(t) > tierRank(currentTier)
          return (
            <button
              key={t}
              type="button"
              onClick={() => onChangeTier(t)}
              disabled={switchingThisSub}
              title={
                isUpgrade
                  ? `שדרוג ל-${TIER_LABEL[t]}: מיידי, בתשלום ההפרש על הזמן שנשאר`
                  : `מעבר ל-${TIER_LABEL[t]}: יחל בסוף תקופת החיוב הנוכחית`
              }
              className="btn btn-s"
            >
              {isUpgrade ? 'שדרוג ל־' : 'מעבר ל־'}
              {TIER_LABEL[t]}
            </button>
          )
        })}
        {isActive && !isCancelled && (
          <button type="button" onClick={onCancel} className="btn btn-g bad">
            ביטול המנוי
          </button>
        )}
      </div>
    </li>
  )
}

/** The app's switch: a square one, orange when it is on. */
function MarketingToggle({
  enabled,
  saving,
  onChange,
}: {
  enabled: boolean
  saving: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label="התראות במייל"
      disabled={saving}
      onClick={() => onChange(!enabled)}
      className="switch"
    />
  )
}

function TxStatusBadge({ status }: { status: string }) {
  const s = status.toUpperCase()
  const good = s === 'COMPLETED' || s === 'CAPTURED'
  const pending = s === 'PENDING' || s === 'PARTIALLY_REFUNDED'
  const label = good
    ? 'הושלם'
    : pending
      ? 'בהמתנה'
      : s === 'REFUNDED'
        ? 'הוחזר'
        : s === 'DECLINED'
          ? 'נדחה'
          : s
  return <span className={good ? 'good' : pending ? 'warm' : 'bad'}>{label}</span>
}
