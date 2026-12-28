import type { VercelRequest, VercelResponse } from '@vercel/node'
import crypto from 'node:crypto'
import { initializeApp, cert, getApps, type App } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import nodemailer from 'nodemailer'

/* ── Outgoing-email counter (twin of api/paypal.ts) ─────────────────
 *  Counts every email into metrics/emailSends (UTC hourly buckets) so
 *  the admin dashboard can show sent-in-24h vs the ~500/day Gmail cap. */
function recordEmailSent(): void {
  try {
    const bucket = new Date().toISOString().slice(0, 13)
    void getFirestore(getFirebase())
      .collection('metrics')
      .doc('emailSends')
      .set(
        {
          hours: { [bucket]: FieldValue.increment(1) },
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      )
      .catch(() => {})
  } catch {
    /* never let counting break email sending */
  }
}
function makeCountedTransport(
  config: Record<string, unknown>,
): ReturnType<typeof nodemailer.createTransport> {
  const t = nodemailer.createTransport(
    config as unknown as Parameters<typeof nodemailer.createTransport>[0],
  )
  return new Proxy(t, {
    get(target, prop, recv) {
      const val = Reflect.get(target, prop, recv)
      if (prop === 'sendMail' && typeof val === 'function') {
        return (...args: unknown[]) => {
          recordEmailSent()
          return (val as (...a: unknown[]) => unknown).apply(target, args)
        }
      }
      return typeof val === 'function'
        ? (val as (...a: unknown[]) => unknown).bind(target)
        : val
    },
  }) as ReturnType<typeof nodemailer.createTransport>
}

/**
 * Server-side product-key redemption. Replaces the previous flow
 * where the Electron client read `productKeys/{key}` directly via
 * the Web SDK to validate the key and then wrote `redeemedBy` to
 * claim it.
 *
 * Why the client path was risky:
 *   - For the read to work, Firestore rules had to allow ANY
 *     authenticated user to `get` an unredeemed productKey doc.
 *     That meant a determined attacker who could guess the key
 *     format (XXXX-XXXX-XXXX-XXXX, base32-ish) could brute-force
 *     the API and harvest unclaimed keys without ever paying.
 *   - The validation logic ("is this key expired? is it taken?")
 *     ran in the client. Anyone with a debugger could patch it
 *     out and write the `redeemedBy` field on an already-redeemed
 *     key, hijacking another user's license.
 *
 * Why this endpoint is safe:
 *   - Caller proves identity via a Firebase Auth ID token; we
 *     never trust the body for `uid` or `email`. Token verification
 *     uses Firebase Admin which is online with Google so a revoked
 *     or expired session bounces immediately.
 *   - The actual read+write runs inside a Firestore transaction
 *     with Admin SDK credentials. Once we tighten the
 *     `productKeys` rule to `allow read, write: if false` from the
 *     client side, there is no client path to keys at all — only
 *     this endpoint can touch them, and only after token check.
 *   - Error messages collapse "not found" and "permission denied"
 *     into a single "המפתח לא נמצא" so a probing attacker can't
 *     distinguish "key never existed" from "key was redeemed by
 *     someone else and the rules now hide it" — both look the same.
 *
 * Required env vars (already set):
 *   FIREBASE_SERVICE_ACCOUNT
 */

const KEY_FORMAT = /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/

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

/* ──────────────────────────────────────────────────────────────
 *  Website session-token verifier (mirror of paypal.ts)
 *
 *  Desktop callers always send a Firebase ID token; the website
 *  uses our HMAC-signed session JWT instead (paid via /api/paypal
 *  ?action=session) because we deliberately avoided shipping the
 *  Firebase Web SDK to the public site. Accept either here so the
 *  /revisions web page can redeem keys with the same token it
 *  already has, without forcing the user to authenticate twice.
 *
 *  Keep the HMAC secret + JWT shape exactly aligned with paypal.ts
 *  → signSessionToken / verifySessionToken. If those move, mirror
 *  the change here too (the per-file no-shared-helpers convention
 *  was forced on us by Vercel's bundler).
 * ────────────────────────────────────────────────────────────── */
interface WebSessionClaims {
  uid: string
  email: string
  iat: number
  exp: number
}

function b64urlDecode(s: string): Buffer {
  const padded = s
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(s.length + ((4 - (s.length % 4)) % 4), '=')
  return Buffer.from(padded, 'base64')
}

function verifyWebSessionToken(token: string): WebSessionClaims | null {
  if (!token) return null
  const secret = process.env.RENEW_TOKEN_SECRET
  if (!secret) return null
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [headerB64, payloadB64, sigB64] = parts
    const expected = crypto
      .createHmac('sha256', Buffer.from(secret, 'utf8'))
      .update(`${headerB64}.${payloadB64}`)
      .digest()
    const actual = b64urlDecode(sigB64)
    if (expected.length !== actual.length) return null
    if (!crypto.timingSafeEqual(expected, actual)) return null
    const claims = JSON.parse(
      b64urlDecode(payloadB64).toString('utf8'),
    ) as WebSessionClaims
    const now = Math.floor(Date.now() / 1000)
    if (claims.exp && claims.exp < now) return null
    if (!claims.uid || !claims.email) return null
    return claims
  } catch (err) {
    console.warn('[keys/redeem] verifyWebSessionToken failed:', err)
    return null
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  const body = req.body as {
    idToken?: string
    sessionToken?: string
    key?: string
  }
  const idToken = (body.idToken || '').trim()
  const sessionToken = (body.sessionToken || '').trim()
  const rawKey = (body.key || '').trim().toUpperCase()

  if (!idToken && !sessionToken) {
    return res.status(401).json({ ok: false, error: 'אסימון אימות חסר' })
  }
  if (!KEY_FORMAT.test(rawKey)) {
    return res.status(400).json({
      ok: false,
      error: 'פורמט מפתח לא תקין. צריך להיות XXXX-XXXX-XXXX-XXXX',
    })
  }

  try {
    const app = getFirebase()
    const auth = getAuth(app)
    const db = getFirestore(app)

    // Resolve {uid, email} from whichever token type we got. The
    // desktop sends a Firebase ID token (has Firebase Web SDK
    // loaded); the website /revisions page sends a session JWT
    // (no SDK on the page — purely server-issued). The Firebase
    // path also returns `emailVerified` from the decoded token,
    // which we use for the optional ENFORCE_EMAIL_VERIFIED gate.
    // The session path can't tell us emailVerified directly, so
    // we read it from the Firebase Auth user record AS A SECOND
    // ROUND-TRIP when the gate is on — keeps the happy path fast
    // for the common case where the gate is off.
    let uid: string
    let email: string
    let emailVerified: boolean

    if (idToken) {
      let decoded
      try {
        decoded = await auth.verifyIdToken(idToken, true)
      } catch (err) {
        console.warn('keys/redeem: id token verification failed', err)
        return res
          .status(401)
          .json({ ok: false, error: 'אימות נכשל. התחברו מחדש ונסו שוב' })
      }
      uid = decoded.uid
      email = (decoded.email || '').toLowerCase().trim()
      emailVerified = decoded.email_verified === true
    } else {
      const claims = verifyWebSessionToken(sessionToken)
      if (!claims) {
        return res
          .status(401)
          .json({ ok: false, error: 'אימות נכשל. התחברו מחדש ונסו שוב' })
      }
      uid = claims.uid
      email = claims.email.toLowerCase().trim()
      // Lookup emailVerified only when the gate is actually on —
      // avoids an extra Auth round-trip for the common case.
      if (process.env.ENFORCE_EMAIL_VERIFIED === 'true') {
        try {
          const u = await auth.getUser(uid)
          emailVerified = u.emailVerified === true
        } catch (err) {
          console.warn('keys/redeem: getUser failed', err)
          emailVerified = false
        }
      } else {
        // Gate off — we never check this; assume true so the
        // downstream condition is always false.
        emailVerified = true
      }
    }

    if (!email) {
      return res
        .status(400)
        .json({ ok: false, error: 'לא נמצא מייל בחשבון' })
    }
    // Email-verified gate. Otherwise an attacker registers
    // someone-else's-email@example.com, signs in, and redeems
    // any key that was bought with that email but never claimed
    // (an unredeemed productKey with redeemedBy=null and
    // buyerEmail=victim). The signup flow already issues users
    // with emailVerified=true; the migration covers pre-existing
    // users.
    if (process.env.ENFORCE_EMAIL_VERIFIED === 'true' && !emailVerified) {
      return res.status(403).json({
        ok: false,
        error: 'יש לאמת את כתובת המייל לפני מימוש מפתח.',
      })
    }

    // A blocked account can't take a key. The website's session lives a day, so it is
    // checked here for both kinds of sign-in.
    if ((await db.collection('users').doc(uid).get()).data()?.blocked === true) {
      return res
        .status(403)
        .json({ ok: false, error: 'החשבון שלך הושבת. פנה למנהל המערכת לבירור.' })
    }

    // ── Account-key lock: enforce one active key per account ──
    //
    // User asked: "if a user redeemed one key, their account is
    // locked to that key. If the key expires and they BUY A NEW
    // ONE (instead of renewing), the system should delete the old
    // key from their account and set the new one."
    //
    // We query for any keys currently linked to this uid BEFORE
    // the transaction. Inside the transaction we then unset those
    // links (set redeemedBy=null + record `replacedByKey`) so the
    // account is single-key going forward. The old key documents
    // stick around for audit / support — only the redemption
    // pointer is cleared.
    //
    // Race window: between this query and the txn, a parallel
    // redemption from the same uid could slip in. In practice this
    // means two simultaneous clicks of "redeem" — extremely rare,
    // and the worst-case outcome is one stray un-cleared old key
    // that the /account page just won't show as primary (it picks
    // the longest-lived one). Tolerable.
    const priorKeysSnap = await db
      .collection('productKeys')
      .where('redeemedBy', '==', uid)
      .get()
    const priorKeyIds = priorKeysSnap.docs
      .map((d) => d.id)
      .filter((id) => id !== rawKey)
    // A key the account is paying for right now is never pushed aside: PayPal
    // would go on charging for a key the account no longer holds.
    const payingFor = priorKeysSnap.docs.some((d) => {
      const k = d.data() as {
        subscriptionId?: string | null
        subscriptionStatus?: string | null
        expiresAt?: string | null
      }
      return (
        d.id !== rawKey &&
        !!k.subscriptionId &&
        k.subscriptionStatus === 'active' &&
        Date.parse(String(k.expiresAt || '')) > Date.now()
      )
    })
    if (payingFor) {
      return res.status(409).json({
        ok: false,
        error:
          'בחשבון הזה כבר יש מנוי פעיל בתשלום. כדי להשתמש במפתח החדש, בטלו קודם את המנוי הקיים בחשבון שלי באתר, וכך לא תחויבו פעמיים.',
      })
    }

    // Atomic read+write inside a transaction. If two clients race
    // to redeem the same key, Firestore retries one and the second
    // attempt sees the already-redeemed state and bounces.
    const result = await db.runTransaction<
      | {
          ok: true
          tier: 'basic' | 'pro' | 'ultra'
          expiresAt: string | null
          keyId: string
          replacedKeys: string[]
          newlyActivated: boolean
        }
      | { ok: false; status: number; error: string }
    >(async (txn) => {
      const ref = db.collection('productKeys').doc(rawKey)
      const snap = await txn.get(ref)
      if (!snap.exists) {
        return { ok: false, status: 404, error: 'המפתח לא נמצא במאגר' }
      }
      const data = snap.data() as {
        redeemedBy?: string | null
        redeemedByEmail?: string | null
        expiresAt?: string | null
        tier?: string
        blocked?: boolean
      }
      // The key's own tier — reported to the app and named in the email. A
      // paid key with no tier predates the tiers and is Pro.
      const keyTier: 'basic' | 'pro' | 'ultra' =
        data.tier === 'basic' || data.tier === 'ultra' ? data.tier : 'pro'

      if (data.blocked) {
        return {
          ok: false,
          status: 400,
          // Don't tell the user "blocked" — looks identical to "not
          // found" so a probing attacker can't distinguish which
          // keys exist-but-blocked from which never existed.
          error: 'המפתח לא נמצא במאגר',
        }
      }

      // Expiry check first — applies regardless of who (if anyone)
      // redeemed it. Without this, a user who already redeemed a
      // key that then expired would re-enter it and see a fresh
      // "you're Pro" success message, which is wrong.
      if (
        data.expiresAt &&
        new Date(data.expiresAt).getTime() < Date.now()
      ) {
        return { ok: false, status: 400, error: 'המפתח פג תוקף' }
      }

      // Already redeemed by THIS user — idempotent success. This
      // path matters because the client used to surface "already
      // yours" as a success too (e.g. user re-runs the modal after
      // a reload). Only reached when the key is still in force,
      // thanks to the expiry check above.
      if (data.redeemedBy === uid) {
        return {
          ok: true,
          tier: keyTier,
          expiresAt: data.expiresAt ?? null,
          keyId: rawKey,
          replacedKeys: [],
          // No state change — the caller should NOT send a
          // "Pro activated" email this round; the user was
          // already Pro.
          newlyActivated: false,
        }
      }

      if (data.redeemedBy && data.redeemedBy !== uid) {
        return {
          ok: false,
          status: 400,
          error: 'המפתח כבר מומש על ידי משתמש אחר',
        }
      }

      // Account-key lock: unset any keys this uid had previously
      // redeemed. Done as blind writes inside the txn (no read
      // first — these docs aren't part of the consistency check
      // for the new redemption). The old key documents are kept
      // for audit / support; only the user-link pointer is cleared
      // and an audit trail is recorded.
      const replacedAt = new Date().toISOString()
      for (const priorId of priorKeyIds) {
        const priorRef = db.collection('productKeys').doc(priorId)
        txn.update(priorRef, {
          redeemedBy: null,
          redeemedByEmail: null,
          replacedAt,
          replacedByKey: rawKey,
        })
      }

      txn.update(ref, {
        redeemedBy: uid,
        redeemedByEmail: email,
        redeemedAt: new Date().toISOString(),
        // Preserve the existing expiry — admin-set keys have one,
        // unbound keys keep `null`. We never invent an expiry here;
        // that's the purchase flow's job in /api/capture.
        expiresAt: data.expiresAt ?? null,
        // If the user is replacing previous keys, record which
        // ones got displaced. The /account page can render a
        // "החלפת מפתח קודם" hint based on this.
        replacedPriorKeys: priorKeyIds,
      })

      return {
        ok: true,
        tier: keyTier,
        expiresAt: data.expiresAt ?? null,
        keyId: rawKey,
        replacedKeys: priorKeyIds,
        // First-time redemption (or replacement of a different
        // key) — caller should send the "Pro activated" email
        // so the user has a record that the activation worked.
        newlyActivated: true,
      }
    })

    if (result.ok) {
      // Pro-activation email — sent only on a NEW redemption
      // (newlyActivated=true), not on the idempotent
      // already-redeemed-by-this-user path. Fire-and-forget;
      // an email failure shouldn't fail the redemption itself.
      if (result.newlyActivated) {
        void sendProActivatedEmail({
          to: email,
          key: result.keyId,
          validUntil: result.expiresAt ? new Date(result.expiresAt) : null,
          tier: result.tier,
        }).catch((err) => {
          console.error('[keys/redeem] pro-activated email failed:', err)
        })
      }
      return res.status(200).json({
        ok: true,
        tier: result.tier,
        expiresAt: result.expiresAt,
        keyId: result.keyId,
        replacedKeys: result.replacedKeys,
      })
    }
    return res
      .status(result.status)
      .json({ ok: false, error: result.error })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'שגיאה לא ידועה'
    console.error('keys/redeem handler failed', err)
    return res.status(500).json({ ok: false, error: message })
  }
}

const WEBSITE_BASE_REDEEM = 'https://www.framelineapp.com'

/**
 * Pro-activation email. Twin of the same-named function in
 * api/paypal.ts (kept duplicated, not shared, because Vercel's
 * per-function bundler has been unreliable with cross-file
 * imports out of api/). Keep the markup in sync if you tweak
 * the design.
 */
/** Hebrew tier names for the activation email. Standalone copy — redeem.ts is
 *  bundled separately (see the note on sendProActivatedEmail). */
const TIER_LABEL_REDEEM: Record<string, string> = {
  free: 'חינם',
  basic: 'Basic',
  pro: 'Pro',
  ultra: 'Ultra',
}
function tierLabelRedeem(v: unknown): string {
  const s = String(v ?? '').toLowerCase()
  return TIER_LABEL_REDEEM[s] ?? 'Pro'
}

async function sendProActivatedEmail(args: {
  to: string
  key: string
  validUntil: Date | null
  /** The redeemed key's tier — names the plan instead of a hardcoded "Pro". */
  tier?: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const validUntilStr = args.validUntil
    ? args.validUntil.toLocaleDateString('he-IL', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        timeZone: 'Asia/Jerusalem',
      })
    : null
  const mail = mails.activated({ key: args.key, until: validUntilStr, tier: args.tier })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: mail.subject,
    html: mail.html,
  })
}

/* mails: a copy of mails/kit.ts, made by scripts/mails.mjs. Edit it there. */
const mails = (() => {
const SITE = 'https://www.framelineapp.com'
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif"
const HEAD = `'IBM Plex Sans Hebrew',${FONT}`

const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const ltr = (s: unknown) => `<span dir="ltr" style="unicode-bidi:isolate;">${s}</span>`
/** ₪499, $9.5 */
const money = (n: number | string, currency = 'ILS') =>
  ltr(`${currency === 'ILS' ? '₪' : currency === 'USD' ? '$' : `${esc(currency)} `}${esc(n)}`)

/* ── what a mail is made of ── */
const text = (html: string) => `<p class="tx" style="margin:0 0 20px;font-size:17px;line-height:1.65;color:#2b2b30;">${html}</p>`
const small = (html: string) => `<p class="mu" style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#6c6c74;">${html}</p>`
const title = (html: string) =>
  `<h2 class="tx" style="margin:32px 0 10px;font-family:${HEAD};font-size:19px;line-height:1.3;font-weight:700;color:#161619;">${html}</h2>`
const link = (url: string, label: string) => `<a class="ln" href="${url}" target="_blank" style="color:#9a5b1c;text-decoration:underline;">${label}</a>`

/** Questions go to the page of the site, not to the mailbox the mails come from. */
const ask = (question = 'יש שאלה?') => `${question} ${link(`${SITE}/contact`, 'לחצו כאן')} ונחזור אליכם.`

/** Lines of a document: what it is on the right, and what it says on the left. */
const rows = (list: (readonly [label: string, value: string] | false | null | undefined)[]) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;border-collapse:collapse;">${list
    .filter((r) => !!r)
    .map(
      ([label, value]) =>
        `<tr><td class="mu hr" valign="top" style="padding:12px 0 12px 16px;border-top:1px solid #e4e4e8;font-size:16px;line-height:1.5;color:#6c6c74;">${label}</td><td class="tx hr" valign="top" align="left" style="padding:12px 0;border-top:1px solid #e4e4e8;font-size:16px;line-height:1.5;font-weight:600;color:#161619;text-align:left;">${value}</td></tr>`,
    )
    .join('')}</table>`

/** The line under all the others: a heavy rule and one large figure. */
const sum = (label: string, value: string, note = '') =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px;border-collapse:collapse;"><tr><td class="tx rl" valign="middle" style="padding:16px 0 0 16px;border-top:2px solid #161619;font-size:17px;line-height:1.4;font-weight:700;color:#161619;">${label}${
    note ? `<br><span class="mu" style="font-size:14px;font-weight:400;color:#6c6c74;">${note}</span>` : ''
  }</td><td class="tx rl big" valign="middle" align="left" style="padding:16px 0 0;border-top:2px solid #161619;font-family:${HEAD};font-size:32px;line-height:1.1;font-weight:700;color:#161619;text-align:left;white-space:nowrap;">${value}</td></tr></table>`

/** What is copied or typed elsewhere: a code, or the key of the product. */
const slab = (value: string, size: number, space: string, label = '') =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;"><tr><td class="sl" align="center" bgcolor="#f2f2f4" style="padding:22px 12px;border-radius:8px;background-color:#f2f2f4;text-align:center;">${
    label ? `<div class="mu" style="margin:0 0 8px;font-size:14px;line-height:1.4;color:#6c6c74;">${label}</div>` : ''
  }<div class="tx" dir="ltr" style="font-family:${size > 30 ? HEAD : "ui-monospace,'SF Mono',Menlo,Consolas,monospace"};font-size:${size}px;line-height:1.2;font-weight:700;letter-spacing:${space};color:#161619;">${value}</div></td></tr></table>`
const code = (value: string) => slab(esc(value), 42, '8px')
const key = (value: string, label = 'מפתח המוצר') => slab(esc(value), 19, '1px', label)

const button = (url: string, label: string) =>
  `<table role="presentation" class="bt" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 28px;"><tr><td align="center" bgcolor="#e8a15d" style="border-radius:8px;background-color:#e8a15d;"><a href="${url}" target="_blank" style="display:block;padding:15px 34px;font-size:17px;line-height:1.3;font-weight:700;color:#1d1509;text-decoration:none;border-radius:8px;">${label}</a></td></tr></table>`

const list = (items: string[]) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">${items
    .map((t) => `<tr><td width="24" valign="top" style="padding:5px 0;font-size:16px;line-height:1.5;color:#c07a34;">✓</td><td class="tx" valign="top" style="padding:5px 0;font-size:16px;line-height:1.5;color:#2b2b30;">${t}</td></tr>`)
    .join('')}</table>`

/** The whole mail. `dark`: the sheet is dark too, for the newsletter, whose colours are chosen in the panel. */
function frame(args: { title: string; body: string; /** what an inbox shows after the subject */ peek?: string; foot?: string; dark?: boolean; extraHead?: string }): string {
  const paper = args.dark ? '#29292c' : '#ffffff'
  const strong = args.dark ? '#f4f4f5' : '#2b2b30'
  return `<!doctype html>
<html dir="rtl" lang="he">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no">
<title>${args.title}</title>
<style>
@font-face{font-family:'IBM Plex Sans Hebrew';font-weight:700;src:url(${SITE}/fonts/plex-hebrew-700.woff2) format('woff2')}
u+.b .gs{background:#000;mix-blend-mode:screen}
u+.b .gd{background:#000;mix-blend-mode:difference}
@media (max-width:620px){
.out{padding:0!important}
.in{padding-left:22px!important;padding-right:22px!important}
.h1{font-size:29px!important}
.bt,.bt td{width:100%!important}
.big{font-size:28px!important}
}
</style>
${args.extraHead ?? ''}
</head>
<body class="b" style="margin:0;padding:0;background-color:#e9e9ec;-webkit-text-size-adjust:100%;">
${args.peek ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:#1f1f22;">${args.peek}${'&#847;&zwnj;&nbsp;'.repeat(60)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#e9e9ec" style="background-color:#e9e9ec;"><tr><td class="out" align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="rtl" style="max-width:600px;font-family:${FONT};">
<tr><td class="in" bgcolor="#1f1f22" align="right" style="padding:28px 40px 20px;background-color:#1f1f22;background-image:url(${SITE}/mail/marks.png);background-position:center bottom;background-size:100% auto;text-align:right;">
<a href="${SITE}" target="_blank" style="text-decoration:none;"><img src="${SITE}/mail/logo.png" width="136" height="30" alt="פריימליין" style="display:block;border:0;font-size:20px;font-weight:700;color:#ffffff;"></a>
<div class="gs"><div class="gd"><h1 class="h1" style="margin:40px 0 0;font-family:${HEAD};font-size:34px;line-height:1.16;font-weight:700;letter-spacing:-.3px;color:#ffffff;">${args.title}</h1></div></div>
</td></tr>
<tr><td class="pp" bgcolor="${paper}" style="background-color:${paper};font-size:0;line-height:0;"><img src="${SITE}/mail/cut.png" width="600" alt="" style="display:block;width:100%;height:auto;border:0;"></td></tr>
<tr><td class="in pp" bgcolor="${paper}" align="right" style="padding:14px 40px 12px;background-color:${paper};color:${strong};text-align:right;">
${args.body}
</td></tr>
<tr><td class="in pp" bgcolor="${paper}" align="right" style="padding:0 40px 32px;background-color:${paper};text-align:right;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="mu hr" style="padding:18px 0 0;border-top:1px solid ${args.dark ? '#3f3f45' : '#e4e4e8'};font-size:13px;line-height:1.7;color:${args.dark ? '#a9a9b0' : '#6c6c74'};">
${args.foot ?? `${ask()}<br>${link(`${SITE}/account`, 'החשבון שלי')} &nbsp;&nbsp; ${link(SITE, 'framelineapp.com')}`}
</td></tr></table>
</td></tr>
</table>
</td></tr></table>
</body>
</html>`
}

interface Mail {
  subject: string
  html: string
  text?: string
}
const PLAN: Record<string, string> = { free: 'חינם', basic: 'Basic', pro: 'Pro', ultra: 'Ultra' }
const plan = (tier?: string | null) => ltr(PLAN[String(tier || 'pro').toLowerCase()] ?? 'Pro')
const planPlain = (tier?: string | null) => PLAN[String(tier || 'pro').toLowerCase()] ?? 'Pro'
const cycle = (days: number) => (days >= 360 ? 'שנתי' : 'חודשי')

const OPENS: Record<string, string[]> = {
  basic: ['הצעות מחיר ומעקב זמן עבודה', 'סבבי תיקונים ומסירה ללקוח', 'כיווץ וידאו', 'חוקי מיון משלכם בהורדות'],
  pro: ['סנכרון אוטומטי של מצלמות והקלטות', 'תמלול וכתוביות', 'סבבי תיקונים ומסירה ללקוח', 'הצעות מחיר ומעקב זמן עבודה', 'כיווץ וידאו וחוקי מיון בהורדות'],
}
const activated = (a: { key: string; until: string | null; tier?: string }): Mail => ({
  subject: `החשבון שלכם פעיל · פריימליין ${planPlain(a.tier)}`,
  html: frame({
    title: `החשבון שלכם עכשיו ${plan(a.tier)}`,
    peek: 'המפתח הופעל, ואפשר להתחיל לעבוד.',
    body:
      text('המפתח הופעל, ואפשר להתחיל לעבוד. אין צורך לעשות שום דבר נוסף.') +
      rows([
        ['המפתח', `<span dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;">…${esc(a.key.slice(-8))}</span>`],
        ['בתוקף עד', a.until ? ltr(esc(a.until)) : 'ללא תפוגה'],
      ]) +
      title('מה פתוח לכם עכשיו') +
      list(OPENS[String(a.tier || 'pro').toLowerCase()] ?? OPENS.pro) +
      button(`${SITE}/account`, 'החשבון שלי'),
  }),
})
return { activated }
})()
/* /mails */
