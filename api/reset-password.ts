import type { VercelRequest, VercelResponse } from '@vercel/node'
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
 * Custom password-reset email sender for the Electron app.
 *
 * Why this exists instead of using Firebase Auth's built-in
 * `sendPasswordResetEmail` from the client:
 *
 *   - The default sender is `noreply@<project>.firebaseapp.com`,
 *     which lands in spam more often and doesn't look like it came
 *     from us. Routing through our Gmail SMTP means the email
 *     comes from the same address (and with the same dark-themed
 *     branding) as the license email the user already trusts.
 *   - We get full control over the Hebrew copy and the dark theme.
 *   - The Electron app calls one HTTP endpoint instead of pulling
 *     in the Firebase client SDK for auth-side-effects.
 *
 * Flow:
 *   1. Electron app POSTs `{ email }` here.
 *   2. We use Firebase Admin to generate a one-time reset link
 *      (Firebase still hosts the actual reset page; we just send
 *      the link via our SMTP).
 *   3. We send an HTML email through Gmail SMTP.
 *   4. We return 200 either way — even if the email isn't
 *      registered — so attackers can't enumerate user accounts by
 *      probing this endpoint.
 *
 * Required env vars (all already set for /api/capture):
 *   FIREBASE_SERVICE_ACCOUNT
 *   GMAIL_USER, GMAIL_APP_PASSWORD
 */

let firebaseApp: App | null = null

function getFirebase(): App {
  if (firebaseApp) return firebaseApp
  const existing = getApps()[0]
  if (existing) {
    firebaseApp = existing
    return firebaseApp
  }
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT
  if (!raw) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT env var not set')
  }
  const parsed = JSON.parse(raw)
  firebaseApp = initializeApp({ credential: cert(parsed) })
  return firebaseApp
}

async function sendResetEmail(to: string, resetUrl: string): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    throw new Error('GMAIL_USER / GMAIL_APP_PASSWORD not set')
  }
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const mail = mails.resetPassword(resetUrl)
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to,
    subject: mail.subject,
    html: mail.html,
  })
}

// The site's public address. Firebase builds the reset link on the action URL
// set in its console (still https://dmplus.net/auth-action — the console
// refuses template edits on this project), so the link is moved onto this
// host here. Only the host changes: /auth-action and its query (mode,
// oobCode, apiKey, lang) are kept, and the page there completes the reset.
const WEBSITE_BASE = 'https://www.framelineapp.com'

function onSiteHost(link: string): string {
  try {
    const u = new URL(link)
    if (u.pathname !== '/auth-action') return link
    return `${WEBSITE_BASE}/auth-action${u.search}`
  } catch {
    return link
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }
  const body = req.body as { email?: string }
  const email = (body.email || '').trim().toLowerCase()
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל לא תקינה' })
  }

  try {
    const app = getFirebase()
    const auth = getAuth(app)

    let resetLink: string
    try {
      resetLink = await auth.generatePasswordResetLink(email)
    } catch (err) {
      // We couldn't generate a reset link. Almost always this is because
      // the email isn't registered — Firebase usually throws
      // auth/user-not-found, but for some accounts it surfaces a generic
      // internal error instead ("Unable to create the email action link"
      // / "INTERNAL ASSERT FAILED"), which used to fall through to the 500
      // branch and leak that raw English string to the app.
      //
      // NEVER leak the reason to the caller: whether the address exists,
      // and whatever Firebase's internal error was, would both let an
      // attacker probe accounts or see a scary technical message. Return
      // the SAME 200 as a real send for *any* link-generation failure; a
      // legitimate user simply retries. We log the details for ourselves.
      const code = (err as { code?: string }).code || ''
      const msg = err instanceof Error ? err.message : String(err)
      console.warn('reset-password: could not generate link for', email, code, msg)
      return res.status(200).json({ ok: true })
    }

    await sendResetEmail(email, onSiteHost(resetLink))
    return res.status(200).json({ ok: true })
  } catch (err) {
    // Genuine server failure (SMTP down, Firebase init, etc.). Log the raw
    // reason for us, but never surface the technical English string to the
    // app — return a Hebrew message the client can show as-is.
    console.error('reset-password handler failed', err)
    return res
      .status(500)
      .json({ ok: false, error: 'שליחת המייל נכשלה. נסו שוב מאוחר יותר.' })
  }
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

const resetPassword = (url: string): Mail => ({
  subject: 'איפוס סיסמה · פריימליין',
  html: frame({
    title: 'איפוס סיסמה',
    peek: 'הקישור תקף לשעה אחת.',
    body:
      text('קיבלנו בקשה לאפס את הסיסמה לחשבון שלכם בפריימליין. לחצו על הכפתור כדי לקבוע סיסמה חדשה.') +
      button(esc(url), 'קביעת סיסמה חדשה') +
      small('הקישור תקף לשעה אחת בלבד.') +
      small('לא ביקשתם לאפס? אפשר להתעלם מהמייל הזה. אי אפשר להחליף לכם את הסיסמה בלי הלחיצה על הכפתור.') +
      small(`הכפתור לא עובד? העתיקו את הקישור לדפדפן:<br><span dir="ltr" style="display:block;margin-top:6px;font-size:12px;line-height:1.5;word-break:break-all;text-align:left;">${esc(url)}</span>`),
  }),
})
return { resetPassword }
})()
/* /mails */
