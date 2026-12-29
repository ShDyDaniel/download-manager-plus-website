import type { VercelRequest, VercelResponse } from '@vercel/node'
import crypto from 'node:crypto'
import { initializeApp, cert, getApps, type App } from 'firebase-admin/app'
import { getFirestore, FieldValue } from 'firebase-admin/firestore'
import {
  S3Client,
  DeleteObjectCommand,
  ListObjectsV2Command,
  ListMultipartUploadsCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3'
import nodemailer from 'nodemailer'

/* ── Outgoing-email counter (twin of api/paypal.ts) ─────────────────
 *  Counts every email into metrics/emailSends (UTC hourly buckets) so
 *  the admin dashboard can show sent-in-24h vs the ~500/day Gmail cap.
 *  The cron is a bulk sender (renewal reminders), so this matters most. */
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
 * Daily Vercel cron — scans `productKeys` for licenses that fall
 * inside any of our reminder windows and haven't been reminded for
 * that specific window yet, and sends each buyer a "renew now"
 * email with a signed link to /buy?renew=<token>.
 *
 * Schedule lives in vercel.json. Hobby plan allows 1 cron per
 * project, which fits — one daily pass at 09:00 UTC (≈ noon Israel
 * time, when people are most likely to actually read email).
 *
 * Security:
 *   Vercel signs cron requests with the CRON_SECRET env var; we
 *   reject anything without a matching Authorization header. This
 *   stops random callers from hammering the endpoint and bursting
 *   our Gmail quota.
 *
 * Reminder schedule — two passes per key:
 *   - 10 days out: gentle heads-up, plenty of time to renew
 *   - 2 days out: last-chance nudge
 *
 *   Each pass is tracked by its own timestamp field on the key
 *   doc (reminder10dSentAt / reminder2dSentAt). On renewal the
 *   capture endpoint clears BOTH so the next cycle's reminders
 *   fire fresh. The windows are wide enough that a missed cron
 *   day (Vercel maintenance, network blip, whatever) still catches
 *   the next day — we'd rather double-stamp a flag than miss a
 *   reminder entirely.
 *
 * Renewal anchors back to /api/capture via a JWT we sign here. The
 * JWT format and secret mirror the one in api/capture.ts and
 * api/renew/info.ts (kept duplicated on purpose — sharing modules
 * across Vercel functions has bitten us before).
 */

const REMINDER_TOKEN_TTL_DAYS = 14
const WEBSITE_BASE = 'https://www.framelineapp.com'

/** Stages of the reminder pipeline. Order matters only for the
 *  loop below — we check them sequentially and break after the
 *  first one that fires for a given key, so the cron never sends
 *  both reminders on the same run even if a key somehow ended up
 *  in both windows. */
const REMINDER_STAGES = [
  {
    kind: '10d' as const,
    /** Field name on the key doc for "this stage already sent". */
    sentField: 'reminder10dSentAt',
    /** Inclusive window: a key in [daysMin, daysMax] triggers this
     *  reminder. Wider than 1 day to absorb the case where the cron
     *  misses a day (we'd rather catch them on day 9 than skip). */
    daysMin: 7,
    daysMax: 10,
  },
  {
    kind: '2d' as const,
    sentField: 'reminder2dSentAt',
    daysMin: 0,
    daysMax: 2,
  },
] as const

interface KeyDoc {
  key: string
  buyerEmail?: string
  /** Set when the key has been redeemed by an account. Used as a
   *  fallback recipient when buyerEmail is missing (legacy keys
   *  predating the buyerEmail field still have this from the redeem
   *  flow, which lets the renewal cron find them anyway). */
  redeemedByEmail?: string
  expiresAt?: string
  tier?: string
  /** Legacy single-reminder field — ignored by the new logic but
   *  retained on doc reads so the typecheck doesn't blow up on old
   *  data. The new fields below replace it. */
  reminderSentAt?: string | null
  /** Stamped when the 10-day-out reminder is sent. Missing/null =
   *  not yet sent for the current cycle. */
  reminder10dSentAt?: string | null
  /** Stamped when the 2-day-out reminder is sent. */
  reminder2dSentAt?: string | null
  // Some legacy docs store buyer uid here.
  buyerUid?: string
  redeemedBy?: string | null
  /** When set, this key is backed by an auto-renewing PayPal
   *  subscription — the user doesn't need our manual-renewal
   *  reminders because PayPal handles the recurring charge. We
   *  skip these in the 10d/2d reminder loop. */
  subscriptionId?: string
  /** PayPal subscription state: 'active' | 'cancelled' | 'expired' |
   *  'past_due'. A cancelled/expired sub no longer auto-renews, so it
   *  qualifies for the expiry reminders below. */
  subscriptionStatus?: string
  subscriptionPlanDays?: number
  billingHistory?: Array<{
    eventId?: string
    amount?: number
    currency?: string
    at?: string
  }>
  // String index signature — makes KeyDoc structurally a Record,
  // which lets us cast freely to Record<string, unknown> for
  // dynamic-key lookups (reminder stamps + annual-report stamps).
  // Without this, TS 5.9's stricter cast rules reject the
  // `as Record<string, unknown>` cast as "non-overlapping types".
  // The unknown value type doesn't downgrade typed properties —
  // TS still resolves `data.expiresAt` as `string | undefined`
  // because explicit properties take precedence over the index
  // signature.
  [field: string]: unknown
}

// ----- JWT (sign) ----------------------------------------------------

function b64urlEncode(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function renewTokenSecret(): Buffer {
  const s = process.env.RENEW_TOKEN_SECRET
  if (!s) throw new Error('RENEW_TOKEN_SECRET env var not set')
  // UTF-8 bytes, not hex — see capture.ts comment for the rationale.
  return Buffer.from(s, 'utf8')
}

function signRenewToken(uid: string, key: string): string {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + REMINDER_TOKEN_TTL_DAYS * 86400
  const header = b64urlEncode(
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  )
  const payload = b64urlEncode(
    Buffer.from(JSON.stringify({ uid, key, iat, exp })),
  )
  const signature = b64urlEncode(
    crypto
      .createHmac('sha256', renewTokenSecret())
      .update(`${header}.${payload}`)
      .digest(),
  )
  return `${header}.${payload}.${signature}`
}

// ----- Firebase ------------------------------------------------------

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

// ----- Email ---------------------------------------------------------

function formatExpiryHebrew(date: Date): string {
  return date.toLocaleDateString('he-IL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Jerusalem',
  })
}

function daysUntil(date: Date): number {
  return Math.max(
    0,
    Math.ceil((date.getTime() - Date.now()) / (24 * 60 * 60 * 1000)),
  )
}

/** Hebrew tier names for the reminder email. Standalone copy — this cron is
 *  bundled separately from the rest of the api. */
const TIER_LABEL_REMINDER: Record<string, string> = {
  free: 'חינם',
  basic: 'Basic',
  pro: 'Pro',
  ultra: 'Ultra',
}

async function sendReminderEmail(
  to: string,
  renewUrl: string,
  expiresAt: Date,
  tier?: string,
): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    throw new Error('GMAIL_USER / GMAIL_APP_PASSWORD not set')
  }
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const mail = mails.reminder({ url: renewUrl, until: formatExpiryHebrew(expiresAt), days: daysUntil(expiresAt), tier, linkDays: REMINDER_TOKEN_TTL_DAYS })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to,
    subject: mail.subject,
    html: mail.html,
  })
}

// ----- Cron handler --------------------------------------------------

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Vercel cron hits us with `Authorization: Bearer <CRON_SECRET>`.
  // Reject anything else so the endpoint can't be invoked by random
  // outsiders to drain our Gmail quota.
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret) {
    const auth = req.headers['authorization']
    if (auth !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' })
    }
  }

  // PayMe tells us about renewals only three times in 90 seconds, so once a
  // day the payment server asks it about everyone. Its own request, so it has
  // its own time limit; it reports its own faults to the owner.
  const payme = fetch(`${WEBSITE_BASE}/api/paypal?action=payme-reconcile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cronSecret || ''}` },
    body: '{}',
    signal: AbortSignal.timeout(55_000),
  })
    .then((r) => r.json() as Promise<unknown>)
    .catch((err: unknown) => {
      console.error('[cron] payme-reconcile failed', err)
      return { ok: false }
    })

  try {
    const app = getFirebase()
    const db = getFirestore(app)

    // Widest reminder window currently configured — used as the
    // upper bound on the Firestore query. Everything between now
    // and that horizon comes back and we filter per-stage in JS.
    const horizonDays = Math.max(
      ...REMINDER_STAGES.map((s) => s.daysMax),
    )
    const now = Date.now()
    const horizonEnd = now + horizonDays * 24 * 60 * 60 * 1000

    const snap = await db
      .collection('productKeys')
      .where('expiresAt', '>=', new Date(now).toISOString())
      .where('expiresAt', '<=', new Date(horizonEnd).toISOString())
      .get()

    const results: Array<{
      key: string
      stage?: '10d' | '2d'
      action: 'sent' | 'skipped' | 'failed'
      reason?: string
    }> = []

    for (const doc of snap.docs) {
      const data = doc.data() as KeyDoc
      const key = doc.id
      const buyerEmail = (
        data.buyerEmail || data.redeemedByEmail || ''
      ).trim()
      const expiresAtIso = data.expiresAt

      // Auto-renewing subscriptions handle themselves via PayPal —
      // reminding them to "manually renew" would confuse + risk a
      // double charge. BUT a subscription the user CANCELLED won't
      // renew: it just runs out at expiresAt, so those users DO need
      // the heads-up. So we skip only subscriptions still live in
      // PayPal (status active / past_due / unset). 'cancelled' and
      // 'expired' fall through to the reminder windows below.
      const subStatus = String(data.subscriptionStatus || '').toLowerCase()
      const subWillAutoRenew =
        Boolean(data.subscriptionId) &&
        subStatus !== 'cancelled' &&
        subStatus !== 'expired'
      if (subWillAutoRenew) {
        results.push({ key, action: 'skipped', reason: 'auto-renewing subscription' })
        continue
      }

      if (!buyerEmail) {
        results.push({ key, action: 'skipped', reason: 'no buyer email' })
        continue
      }
      if (!expiresAtIso) {
        results.push({ key, action: 'skipped', reason: 'no expiry' })
        continue
      }

      const expiresAt = new Date(expiresAtIso)
      const daysLeft = Math.ceil(
        (expiresAt.getTime() - now) / (24 * 60 * 60 * 1000),
      )

      // Find the first stage this key qualifies for. We break after
      // sending so a single cron run never fires two reminders on
      // the same key — even with weirdly overlapping windows the
      // user gets one email per day at most.
      let firedStage:
        | { kind: '10d' | '2d'; sentField: string }
        | undefined
      for (const stage of REMINDER_STAGES) {
        if (daysLeft < stage.daysMin || daysLeft > stage.daysMax) continue
        // Per-stage idempotency: each stage has its own *SentAt
        // field; once stamped we don't re-send for the same cycle.
        // extendLicense in capture.ts clears both stamps on renewal
        // so the new cycle gets a fresh shot at both reminders.
        // Double-cast through `unknown` is required because KeyDoc
        // has no general string index signature, and Vercel's
        // per-function tsc rejects the direct `as Record<...>` cast.
        const alreadySent = (data as unknown as Record<string, unknown>)[
          stage.sentField
        ] as string | null | undefined
        if (alreadySent) continue
        firedStage = stage
        break
      }

      if (!firedStage) {
        results.push({
          key,
          action: 'skipped',
          reason: `outside any window or already reminded (daysLeft=${daysLeft})`,
        })
        continue
      }

      // The user's uid lives in either buyerUid or redeemedBy
      // depending on when the doc was created. Renewal works without
      // it (we identify by `key` from the token), but we still
      // include it in the JWT for audit + future use.
      const uid = data.buyerUid || data.redeemedBy || ''
      const token = signRenewToken(uid, key)
      const renewUrl = `${WEBSITE_BASE}/buy?renew=${encodeURIComponent(token)}`

      try {
        await sendReminderEmail(buyerEmail, renewUrl, expiresAt, data.tier)
        await doc.ref.update({
          [firedStage.sentField]: new Date().toISOString(),
        })
        results.push({ key, stage: firedStage.kind, action: 'sent' })
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unknown'
        console.error(
          `cron: failed to send ${firedStage.kind} reminder for ${key}:`,
          err,
        )
        results.push({
          key,
          stage: firedStage.kind,
          action: 'failed',
          reason: message,
        })
      }
    }

    const sent = results.filter((r) => r.action === 'sent').length
    const skipped = results.filter((r) => r.action === 'skipped').length
    const failed = results.filter((r) => r.action === 'failed').length
    console.info(
      `[cron/expiry-reminders] scanned ${results.length} keys; sent=${sent} skipped=${skipped} failed=${failed}`,
    )

    // ─── Annual billing report (sec. 13ב(ב1)) ─────────────────
    // Once a year, on March 1st (Israel time), email each
    // subscriber a summary of every charge from the previous
    // calendar year. This is a hard legal requirement for
    // continuing transactions, regardless of how the user is
    // billed. Idempotent — each key gets stamped with
    // annualReport{YEAR}SentAt so a re-run on the same day
    // doesn't double-send.
    const annualResults = await maybeSendAnnualReports(db)

    // ─── Storage purge sweep ──────────────────────────────────
    // Warn-then-delete the R2 videos of users who lost access (lapsed
    // subscription / ended trial). Two emails, then deletion after the
    // grace window. Runs in this same daily cron (Hobby = 1 cron).
    const purgeResults = await runStoragePurgeSweep(db)

    // ─── Client-delivery expiry sweep ─────────────────────────
    // Delete the R2 videos + doc of any client delivery whose chosen
    // expiry (3 / 7 / 14 days) has passed. Independent of the lapsed-
    // access purge above — this is a per-item TTL.
    const deliveryResults = await runDeliveryExpirySweep(db)

    // ─── Storage janitor ──────────────────────────────────────
    // Guarantees the bucket never accumulates garbage: aborts
    // incomplete multipart uploads (a cancelled/crashed upload keeps
    // billing storage invisibly) and deletes orphaned media objects
    // whose round/delivery record is gone. 48h grace so an upload
    // that's mid-flight right now is never touched.
    const janitorResults = await runStorageJanitor(db)

    // ─── Daily quota-abuse audit ──────────────────────────────
    // Authoritative daily check: block + Telegram-alert any user whose
    // ACTUAL usage (storage summed from R2-backed docs; recorded
    // transcription/token usage) exceeds their tier's limits — catches
    // anyone who bypassed the real-time gates. Skipped during beta.
    const auditResults = await runQuotaAbuseAudit(db)

    // ─── Blocks that are only marked ──────────────────────────
    // The audit above marks an account as blocked. Closing its sign-in and its
    // computers is done in one place, by the server's other file.
    const blocks = await fetch(`${WEBSITE_BASE}/api/paypal?action=enforce-blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cronSecret || ''}` },
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    })
      .then((r) => r.json() as Promise<unknown>)
      .catch((err: unknown) => {
        console.error('[cron] enforce-blocks failed', err)
        return { ok: false }
      })

    // ─── Remote-support purge backstop ────────────────────────
    // Stopped support sessions delete their R2 data ~5 min after stop
    // (lazily / app-driven). This daily sweep guarantees anything that
    // slipped through (app closed, admin tab shut) is still wiped.
    const supportPurge = await runSupportPurgeSweep(db)

    // ─── Transcription-history cloud expiry ───────────────────
    const historyExpiry = await runHistoryExpirySweep(db)

    // ─── A new yt-dlp release waits for approval ──────────────
    const ytdlp = await notifyNewYtdlp(db)

    // NOTE: Firestore backups used to run here too. They've moved
    // entirely to the dedicated Cloudflare backup worker
    // (dmplus-backup-cron → admin-run-auto-backup), so the two systems
    // stay separate and never double-run. Don't re-add a backup sweep
    // to this cron.

    return res.status(200).json({
      ok: true,
      scanned: results.length,
      sent,
      skipped,
      failed,
      results,
      annual: annualResults,
      purge: purgeResults,
      deliveries: deliveryResults,
      janitor: janitorResults,
      audit: auditResults,
      blocks,
      supportPurge,
      historyExpiry,
      ytdlp,
      payme: await payme,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'שגיאה לא ידועה'
    console.error('cron/expiry-reminders failed', err)
    return res.status(500).json({ ok: false, error: message })
  }
}

// ─── Annual billing report ────────────────────────────────────

/** Check if today is March 1st (Israel time). The annual report is
 *  triggered on this date per sec. 13ב(ב1) — the law says "during
 *  March" but most practitioners interpret as "early in March", and
 *  the 1st gives users the maximum time to review/dispute. */
function isMarchFirstIsraelTime(): boolean {
  // Convert "now" to Israel time by formatting through Intl, then
  // parsing the resulting MM-DD. Simpler than a tz library; works
  // because we only care about the date, not exact moment.
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    month: '2-digit',
    day: '2-digit',
  })
  const parts = fmt.format(new Date()).split('-')
  // 'en-CA' gives YYYY-MM-DD, but with the format above we only
  // get MM-DD. The parts will be ['03', '01'] on March 1st.
  if (parts.length === 2) {
    return parts[0] === '03' && parts[1] === '01'
  }
  // Defensive: if parsing weird, just don't send (better than
  // false positive).
  return false
}

async function maybeSendAnnualReports(
  db: ReturnType<typeof getFirestore>,
): Promise<{ ran: boolean; sent: number; failed: number; skipped: number }> {
  if (!isMarchFirstIsraelTime()) {
    return { ran: false, sent: 0, failed: 0, skipped: 0 }
  }
  const year = new Date().getFullYear() - 1 // report for PREVIOUS year
  const stampField = `annualReport${year}SentAt` as const
  const yearStart = new Date(`${year}-01-01T00:00:00Z`).toISOString()
  const yearEnd = new Date(`${year + 1}-01-01T00:00:00Z`).toISOString()

  // Pull every productKey backed by a subscription that has any
  // billing history. We can't filter inside Firestore (Firestore
  // doesn't support array-of-objects-with-date predicates) so we
  // post-filter in code.
  const snap = await db
    .collection('productKeys')
    .where('subscriptionId', '!=', null)
    .get()

  let sent = 0
  let failed = 0
  let skipped = 0
  for (const doc of snap.docs) {
    const data = doc.data() as KeyDoc
    const recipient = (data.buyerEmail || data.redeemedByEmail || '').trim()
    if (!recipient) {
      skipped += 1
      continue
    }
    // Already sent this year's report? Skip. Cast through unknown
    // because the stamp field name (annualReport{year}SentAt) is
    // computed at runtime — KeyDoc doesn't declare it statically.
    if ((data as unknown as Record<string, unknown>)[stampField]) {
      skipped += 1
      continue
    }
    // Filter the billing history to last calendar year's charges.
    const charges = (data.billingHistory || []).filter((c) => {
      if (!c.at) return false
      return c.at >= yearStart && c.at < yearEnd
    })
    if (charges.length === 0) {
      skipped += 1
      continue
    }
    try {
      await sendAnnualReportEmail({
        to: recipient,
        year,
        charges,
        keyId: doc.id,
      })
      await doc.ref.update({ [stampField]: new Date().toISOString() })
      sent += 1
    } catch (err) {
      console.error(`annual report failed for ${doc.id}:`, err)
      failed += 1
    }
  }
  return { ran: true, sent, failed, skipped }
}

async function sendAnnualReportEmail(args: {
  to: string
  year: number
  charges: Array<{ amount?: number; currency?: string; at?: string }>
  keyId: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const totalByCurrency: Record<string, number> = {}
  const charges = args.charges
    .slice()
    .sort((a, b) => (a.at || '').localeCompare(b.at || ''))
    .map((c) => {
      const amount = c.amount || 0
      const currency = c.currency || 'ILS'
      totalByCurrency[currency] = Math.round(((totalByCurrency[currency] || 0) + amount) * 100) / 100
      const date = c.at
        ? new Date(c.at).toLocaleDateString('he-IL', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            timeZone: 'Asia/Jerusalem',
          })
        : '—'
      return { date, amount, currency }
    })
  const mail = mails.yearly({
    year: args.year,
    charges,
    totals: Object.entries(totalByCurrency).map(([currency, amount]) => ({ currency, amount })),
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: mail.subject,
    html: mail.html,
  })
}

/* ═══════════════════════════════════════════════════════════════
 *  Storage purge — warn-then-delete R2 files for lapsed users
 *
 *  Users who lose access (subscription expired / cancelled-and-ended,
 *  or a 7-day trial that ended) can't reach their Revisions videos.
 *  We don't delete immediately — a grace window lets them renew and
 *  "rescue" their files. Per-user timeline (tracked on the user doc):
 *    - day 0  (first run with no access): warning #1 + stamp filesPurgeAt
 *    - day 11 (3 days before): warning #2 (final)
 *    - day 14 (>= filesPurgeAt): delete every R2 video + note media,
 *      free the quota.
 *  Regaining access clears the countdown. Only OUR R2 storage is
 *  touched — Google-Drive videos live in the user's own Drive and are
 *  never deleted by us.
 * ═══════════════════════════════════════════════════════════════ */

const PURGE_GRACE_DAYS = 14
const PURGE_FINAL_WARN_DAYS = 3
const R2_BUCKET = (process.env.R2_BUCKET || '').trim()

let _r2: S3Client | null = null
function getR2OrNull(): S3Client | null {
  if (_r2) return _r2
  const accountId = process.env.R2_ACCOUNT_ID
  const accessKeyId = process.env.R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
  if (!accountId || !accessKeyId || !secretAccessKey || !R2_BUCKET) return null
  _r2 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  return _r2
}

async function r2Delete(r2: S3Client, key: string): Promise<void> {
  if (!key) return
  await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }))
}

/** Age out cloud copies of saved transcriptions.
 *
 *  The cloud copy exists to carry a run BETWEEN a user's machines, not to
 *  archive it — transcripts are heavy. After 30 days the body is dropped and
 *  the index entry removed; the machines that already downloaded it keep their
 *  copies, and the app marks those as local-only.
 *
 *  Deliberately writes NO tombstone: that would read as "the user deleted this"
 *  and make every other machine erase its local copy. Without this sweep a user
 *  who stops opening the app would leave their transcripts in R2 forever. */
async function runHistoryExpirySweep(
  db: ReturnType<typeof getFirestore>,
): Promise<{ ran: boolean; purged: number }> {
  const r2 = getR2OrNull()
  if (!r2) return { ran: false, purged: 0 }
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000
  let purged = 0
  try {
    const snap = await db.collection('userHistory').get()
    for (const doc of snap.docs) {
      const d = doc.data() as {
        entries?: Record<string, { id?: string; updatedAt?: number; createdAt?: number }>
      }
      const entries = { ...(d.entries || {}) }
      let changed = false
      for (const [id, e] of Object.entries(entries)) {
        const at = Number(e?.updatedAt) || Number(e?.createdAt) || 0
        if (at && at < cutoff) {
          await r2Delete(r2, `history/${doc.id}/${id}.json`).catch(() => {})
          delete entries[id]
          changed = true
          purged++
        }
      }
      if (changed) await doc.ref.set({ entries, updatedAt: Date.now() }, { merge: true })
    }
  } catch {
    /* best-effort backstop */
  }
  return { ran: true, purged }
}

/** Backstop for the remote-support 5-min purge: wipe R2 data for any stopped,
 *  not-yet-purged session whose grace period has passed. */
async function runSupportPurgeSweep(
  db: ReturnType<typeof getFirestore>,
): Promise<{ ran: boolean; purged: number }> {
  const r2 = getR2OrNull()
  if (!r2) return { ran: false, purged: 0 }
  const now = Date.now()
  let purged = 0
  try {
    const snap = await db
      .collection('supportSessions')
      .where('status', '==', 'stopped')
      .where('purged', '==', false)
      .get()
    for (const doc of snap.docs) {
      const s = doc.data() as {
        purgeAt?: number
        logManifest?: Array<{ key: string }>
        screenManifest?: Array<{ key: string }>
      }
      if (!s.purgeAt || now < s.purgeAt) continue
      await Promise.all([
        ...(s.logManifest || []).map((l) => r2Delete(r2, l.key).catch(() => {})),
        ...(s.screenManifest || []).map((sc) => r2Delete(r2, sc.key).catch(() => {})),
      ])
      await doc.ref.set(
        { purged: true, logManifest: [], screenManifest: [], cmdLog: [], updatedAt: now },
        { merge: true },
      )
      purged++
    }
  } catch {
    /* best-effort backstop */
  }
  return { ran: true, purged }
}

/* ──────────────────────────────────────────────────────────────
 *  Storage janitor — the bucket must NEVER hold garbage:
 *   1. Incomplete multipart uploads (cancelled/crashed uploads) are
 *      aborted after 48h — R2 bills their parts as storage even
 *      though they're invisible in the object list.
 *   2. Orphaned media (a {uid}/videos|finals object whose Firestore
 *      round/delivery record no longer exists) is deleted after 48h.
 *  The 48h grace protects live uploads and the moment between
 *  "upload finished" and "doc written".
 * ────────────────────────────────────────────────────────────── */
const JANITOR_GRACE_MS = 48 * 60 * 60 * 1000

async function runStorageJanitor(
  db: ReturnType<typeof getFirestore>,
): Promise<{
  ran: boolean
  multipartsAborted: number
  orphansDeleted: number
  orphanBytes: number
  reason?: string
}> {
  const r2 = getR2OrNull()
  if (!r2) {
    return {
      ran: false,
      multipartsAborted: 0,
      orphansDeleted: 0,
      orphanBytes: 0,
      reason: 'R2 not configured',
    }
  }
  const cutoff = Date.now() - JANITOR_GRACE_MS

  // 1) Abort stale incomplete multipart uploads.
  let multipartsAborted = 0
  try {
    let keyMarker: string | undefined
    let idMarker: string | undefined
    do {
      const r = await r2.send(
        new ListMultipartUploadsCommand({
          Bucket: R2_BUCKET,
          KeyMarker: keyMarker,
          UploadIdMarker: idMarker,
        }),
      )
      for (const u of r.Uploads || []) {
        if (!u.Key || !u.UploadId) continue
        const t = u.Initiated ? new Date(u.Initiated).getTime() : 0
        if (t && t > cutoff) continue // fresh — may still be uploading
        try {
          await r2.send(
            new AbortMultipartUploadCommand({
              Bucket: R2_BUCKET,
              Key: u.Key,
              UploadId: u.UploadId,
            }),
          )
          multipartsAborted += 1
        } catch {
          /* keep sweeping */
        }
      }
      keyMarker = r.IsTruncated ? r.NextKeyMarker : undefined
      idMarker = r.IsTruncated ? r.NextUploadIdMarker : undefined
    } while (keyMarker || idMarker)
  } catch (err) {
    console.error('[janitor] multipart sweep failed', err)
  }

  // 2) Delete orphaned media objects.
  let orphansDeleted = 0
  let orphanBytes = 0
  try {
    const referenced = new Set<string>()
    const projSnap = await db.collection('revisionProjects').get()
    for (const d of projSnap.docs) {
      const k = (d.data() as { r2Key?: string }).r2Key
      if (k) referenced.add(k)
    }
    const delivSnap = await db.collection('deliveries').get()
    for (const d of delivSnap.docs) {
      const videos = (d.data() as { videos?: Array<{ r2Key?: string }> }).videos
      for (const v of videos || []) if (v?.r2Key) referenced.add(v.r2Key)
    }

    let token: string | undefined
    do {
      const r = await r2.send(
        new ListObjectsV2Command({ Bucket: R2_BUCKET, ContinuationToken: token }),
      )
      for (const o of r.Contents || []) {
        const key = o.Key || ''
        // ONLY user media (rounds + deliveries, both key layouts), and
        // installers that stayed behind on their way to GitHub
        // (api/admin/draft-release.ts). Never touch backups/,
        // sync-telemetry/, notes or anything else here.
        const isMedia = /^([^/]+\/(videos|finals)\/|videos\/|release-staging\/)/.test(key)
        if (!isMedia || referenced.has(key)) continue
        const t = o.LastModified ? new Date(o.LastModified).getTime() : 0
        if (t && t > cutoff) continue
        try {
          await r2Delete(r2, key)
          orphansDeleted += 1
          orphanBytes += o.Size || 0
        } catch {
          /* keep sweeping */
        }
      }
      token = r.IsTruncated ? r.NextContinuationToken : undefined
    } while (token)
  } catch (err) {
    console.error('[janitor] orphan sweep failed', err)
  }

  if (multipartsAborted || orphansDeleted) {
    console.info(
      `[janitor] aborted ${multipartsAborted} multipart uploads, deleted ${orphansDeleted} orphans (${orphanBytes} bytes)`,
    )
  }
  return { ran: true, multipartsAborted, orphansDeleted, orphanBytes }
}

/* ──────────────────────────────────────────────────────────────
 *  Client-delivery expiry sweep — per-item TTL (3 / 7 / 14 days).
 *  Deletes the R2 videos + the Firestore doc of every delivery whose
 *  `expiresAt` has passed. Independent of the lapsed-access purge.
 * ────────────────────────────────────────────────────────────── */
async function runDeliveryExpirySweep(
  db: ReturnType<typeof getFirestore>,
): Promise<{ ran: boolean; expired: number; filesDeleted: number; reason?: string }> {
  const r2 = getR2OrNull()
  if (!r2) return { ran: false, expired: 0, filesDeleted: 0, reason: 'R2 not configured' }
  const now = Date.now()
  let expired = 0
  let filesDeleted = 0
  try {
    const snap = await db
      .collection('deliveries')
      .where('expiresAt', '<', now)
      .get()
    for (const doc of snap.docs) {
      const del = doc.data() as {
        videos?: Array<{ r2Key?: string }>
        status?: string
      }
      if (del.status === 'deleted') {
        // Already cleaned — just remove the leftover doc.
        await doc.ref.delete().catch(() => undefined)
        continue
      }
      for (const v of del.videos || []) {
        if (v.r2Key) {
          try {
            await r2Delete(r2, v.r2Key)
            filesDeleted++
          } catch (e) {
            console.warn('[delivery-sweep] r2 delete failed:', v.r2Key, e)
          }
        }
      }
      await doc.ref.delete().catch(() => undefined)
      expired++
    }
  } catch (e) {
    console.warn('[delivery-sweep] failed:', e)
    return { ran: false, expired, filesDeleted, reason: 'sweep error' }
  }
  return { ran: true, expired, filesDeleted }
}

/** yt-dlp's newest official release. The version is in the address its
 *  "latest" page redirects to — GitHub's API would answer the same, but counts
 *  requests per address and Vercel's are shared. '' when it can't be read. */
async function latestYtdlpVersion(): Promise<string> {
  try {
    const r = await fetch('https://github.com/yt-dlp/yt-dlp/releases/latest', {
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
    })
    const to = r.headers.get('location') || ''
    return /\/tag\/(\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d{1,6})?)$/.exec(to)?.[1] || ''
  } catch {
    return ''
  }
}

/** Tell the owner, once per version, that a newer download engine is out: it
 *  reaches users only after it is approved in the admin panel. */
async function notifyNewYtdlp(
  db: ReturnType<typeof getFirestore>,
): Promise<string> {
  try {
    const latest = await latestYtdlpVersion()
    if (!latest) return 'unknown'
    const seenRef = db.collection('adminConfig').doc('global')
    const [cfg, seen] = await Promise.all([
      db.collection('appConfig').doc('global').get(),
      seenRef.get(),
    ])
    if (cfg.data()?.ytdlpApproved === latest) return 'approved'
    if (seen.data()?.ytdlpNotified === latest) return 'already told'
    await sendPurgeTelegramAlert(
      `⬇️ יצאה גירסה חדשה של רכיב ההורדה מיוטיוב: ${latest}\n` +
        'היא תגיע למשתמשים רק אחרי אישור: פאנל ניהול ← הגדרות ← רכיב ההורדה מיוטיוב.',
    )
    await seenRef.set({ ytdlpNotified: latest }, { merge: true })
    return latest
  } catch (e) {
    console.error('[cron] ytdlp notice failed:', e)
    return 'failed'
  }
}

/** Best-effort owner alert in Telegram (same channel as the rest of the
 *  ops alerts). Never throws — a failed alert must not affect the purge. */
async function sendPurgeTelegramAlert(text: string): Promise<void> {
  try {
    const token = process.env.TELEGRAM_ALERT_BOT_TOKEN
    const chatId = process.env.TELEGRAM_ALERT_CHAT_ID
    if (!token || !chatId) return
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    })
  } catch {
    /* ignore */
  }
}

// Operators always keep access — mirror the hardcoded admin set used
// by api/revisions.ts (SERVER_ADMIN_EMAILS) and api/paypal.ts
// (ADMIN_EMAILS), keyed by email since an admin's user-doc role isn't
// guaranteed to be 'admin'. Prevents the purge from ever touching an
// operator account.
const PURGE_ADMIN_EMAILS = new Set(['dyshalts@gmail.com'])

/* ──────────────────────────────────────────────────────────────
 *  Daily quota-abuse audit
 *
 *  Authoritative daily check that catches anyone who exceeded their
 *  tier's limits (e.g. by bypassing the real-time upload gate via a
 *  TOCTOU race or a tampered client). For each non-admin user we compare
 *  ACTUAL usage against their tier's limits:
 *    - Storage: authoritative — we own the R2 objects, summed from the
 *      user's registered rounds + deliveries. A bypass shows here for real.
 *    - Transcription / AI tokens: the server-RECORDED usage. A fully-
 *      tampered client can under-report, but honest-client over-use is
 *      caught; storage (the costly one) is always authoritative.
 *  Over-quota users are BLOCKED (users/{uid}.blocked=true) so the desktop
 *  refuses to operate, and a Telegram alert is sent. The admin reviews the
 *  full details and unblocks from the users tab. Skipped entirely during
 *  beta (everyone is Ultra and numeric caps are bypassed).
 * ────────────────────────────────────────────────────────────── */
type AuditTier = 'free' | 'basic' | 'pro' | 'ultra'
const AUDIT_TIER_RANK: Record<AuditTier, number> = { free: 0, basic: 1, pro: 2, ultra: 3 }
function auditNormTier(v: unknown): AuditTier {
  const s = String(v ?? '').toLowerCase()
  return (['free', 'basic', 'pro', 'ultra'] as string[]).includes(s) ? (s as AuditTier) : 'free'
}
/** The tier a LIVE product key grants. Falls back to 'pro', not 'free' — keys
 *  sold before the tier migration carry no `tier` field, and scoring one of
 *  them at free limits would have this audit BLOCK a paying customer for
 *  "abusing" a quota they never had. Only call it on a key already confirmed
 *  unexpired. Mirrors normalizeKeyTier in the desktop src/lib/tiers.ts. */
function auditKeyTier(v: unknown): AuditTier {
  const s = String(v ?? '').toLowerCase()
  return (['basic', 'pro', 'ultra'] as string[]).includes(s) ? (s as AuditTier) : 'pro'
}
// Code defaults — appConfig/tiers overrides these per field (admin-configured).
// null = unlimited (that dimension is not audited).
const AUDIT_DEFAULT_LIMITS: Record<
  AuditTier,
  { storageGb: number | null; txSec: number | null; aiTokens: number | null }
> = {
  free: { storageGb: 0, txSec: 300, aiTokens: 0 },
  basic: { storageGb: 10, txSec: 3600, aiTokens: 0 },
  pro: { storageGb: 50, txSec: null, aiTokens: 1_000_000 },
  ultra: { storageGb: 100, txSec: null, aiTokens: 5_000_000 },
}
function auditMonthStartUtc(now: number): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}

async function runQuotaAbuseAudit(db: ReturnType<typeof getFirestore>): Promise<{
  ran: boolean
  reason?: string
  scanned: number
  blocked: number
}> {
  // Beta = everyone Ultra, numeric caps bypassed → nothing to audit.
  if (await isBetaOn(db)) return { ran: false, reason: 'beta mode on', scanned: 0, blocked: 0 }

  const now = Date.now()
  const monthStart = auditMonthStartUtc(now)
  const monthKey = new Date(now).toISOString().slice(0, 7)
  const GB = 1024 * 1024 * 1024

  // Effective per-tier limits (defaults merged with admin config).
  const limits: Record<AuditTier, { storageGb: number | null; txSec: number | null; aiTokens: number | null }> =
    JSON.parse(JSON.stringify(AUDIT_DEFAULT_LIMITS))
  try {
    const snap = await db.collection('appConfig').doc('tiers').get()
    const stored = (snap.exists ? snap.data() : {}) as Record<string, Record<string, unknown>>
    for (const t of ['free', 'basic', 'pro', 'ultra'] as AuditTier[]) {
      const c = stored?.[t] || {}
      if ('storageGb' in c) limits[t].storageGb = c.storageGb as number | null
      if ('transcriptionMonthlySec' in c) limits[t].txSec = c.transcriptionMonthlySec as number | null
      if ('aiMonthlyTokens' in c) limits[t].aiTokens = c.aiMonthlyTokens as number | null
    }
  } catch {
    /* keep defaults */
  }

  // ── Bulk scans (one pass each) → aggregate by uid. Cheaper than per-user. ──
  const storageByUid = new Map<string, number>()
  const txByUid = new Map<string, number>()
  const aiByUid = new Map<string, number>()
  const keyTierByUid = new Map<string, AuditTier>()
  try {
    const projSnap = await db.collection('revisionProjects').get()
    for (const d of projSnap.docs) {
      const r = d.data() as { ownerUid?: string; r2Key?: string; videoSizeBytes?: number; status?: string }
      if (r.ownerUid && r.r2Key && r.status !== 'archived') {
        storageByUid.set(r.ownerUid, (storageByUid.get(r.ownerUid) || 0) + (Number(r.videoSizeBytes) || 0))
      }
    }
    const delivSnap = await db.collection('deliveries').get()
    for (const d of delivSnap.docs) {
      const del = d.data() as { ownerUid?: string; status?: string; videos?: Array<{ sizeBytes?: number }> }
      if (!del.ownerUid || del.status === 'deleted') continue
      let s = 0
      for (const v of del.videos || []) s += Number(v.sizeBytes) || 0
      storageByUid.set(del.ownerUid, (storageByUid.get(del.ownerUid) || 0) + s)
    }
    const txSnap = await db.collection('transcriptionQuota').get()
    for (const d of txSnap.docs) {
      const q = d.data() as { monthStart?: number; usedSec?: number }
      if (Number(q.monthStart) === monthStart) txByUid.set(d.id, Number(q.usedSec) || 0)
    }
    const aiSnap = await db.collection('aiUsage').get()
    for (const d of aiSnap.docs) {
      const m = (d.data() as { months?: Record<string, number> }).months || {}
      if (m[monthKey]) aiByUid.set(d.id, Number(m[monthKey]) || 0)
    }
    const keySnap = await db.collection('productKeys').get()
    for (const d of keySnap.docs) {
      const k = d.data() as { redeemedBy?: string; tier?: string; expiresAt?: string }
      if (!k.redeemedBy) continue
      const exp = k.expiresAt ? new Date(k.expiresAt).getTime() : Infinity
      if (Number.isFinite(exp) && exp <= now) continue // expired key doesn't grant a tier
      const t = auditKeyTier(k.tier)
      const cur = keyTierByUid.get(k.redeemedBy)
      if (!cur || AUDIT_TIER_RANK[t] > AUDIT_TIER_RANK[cur]) keyTierByUid.set(k.redeemedBy, t)
    }
  } catch (e) {
    console.warn('[audit] bulk scan failed:', e)
    return { ran: false, reason: 'scan failed', scanned: 0, blocked: 0 }
  }

  const usersSnap = await db.collection('users').get()
  let scanned = 0
  let blocked = 0
  const alerts: string[] = []

  for (const doc of usersSnap.docs) {
    const uid = doc.id
    const u = doc.data() as Record<string, unknown>
    const email = String(u.email || '').toLowerCase()
    // Never touch operators.
    if (PURGE_ADMIN_EMAILS.has(email) || u.role === 'admin') continue
    // Already blocked → don't re-alert / re-write.
    if (u.blocked === true) continue
    scanned++

    // Resolve the user's current entitled tier (max of subscription / trial / key).
    let tier: AuditTier = auditNormTier(u.subscription)
    if (
      u.trialStatus === 'approved' &&
      u.trialExpiresAt &&
      new Date(String(u.trialExpiresAt)).getTime() > now &&
      AUDIT_TIER_RANK.pro > AUDIT_TIER_RANK[tier]
    ) {
      tier = 'pro' // trial grants Pro-tier
    }
    const kt = keyTierByUid.get(uid)
    if (kt && AUDIT_TIER_RANK[kt] > AUDIT_TIER_RANK[tier]) tier = kt

    const lim = limits[tier]
    const violations: string[] = []
    const details: Record<string, unknown> = {}

    // Storage — authoritative. Tolerance: 5% + 100MB (rounding/timing slack).
    const usedStorage = storageByUid.get(uid) || 0
    if (lim.storageGb != null) {
      const limitBytes = lim.storageGb * GB
      const slack = Math.max(limitBytes * 0.05, 100 * 1024 * 1024)
      if (usedStorage > limitBytes + slack) {
        violations.push(
          `אחסון ${(usedStorage / GB).toFixed(2)}GB מתוך ${lim.storageGb}GB`,
        )
        details.storage = { usedGb: +(usedStorage / GB).toFixed(2), limitGb: lim.storageGb }
      }
    }
    // Transcription — recorded usage. 25% grace (mid-month tier changes).
    const usedTx = txByUid.get(uid) || 0
    if (lim.txSec != null && usedTx > lim.txSec * 1.25) {
      violations.push(`תמלול ${Math.round(usedTx / 60)} דק' מתוך ${Math.round(lim.txSec / 60)} דק'`)
      details.transcription = { usedSec: usedTx, limitSec: lim.txSec }
    }
    // AI tokens — recorded usage. 25% grace; for a 0-limit tier, only a
    // meaningful amount counts (ignore tiny residue from a prior paid month).
    const usedAi = aiByUid.get(uid) || 0
    const aiThreshold = lim.aiTokens != null ? (lim.aiTokens > 0 ? lim.aiTokens * 1.25 : 5000) : null
    if (aiThreshold != null && usedAi > aiThreshold) {
      violations.push(`טוקנים ${usedAi.toLocaleString()} מתוך ${(lim.aiTokens || 0).toLocaleString()}`)
      details.tokens = { used: usedAi, limit: lim.aiTokens || 0 }
    }

    if (violations.length === 0) continue

    // Block the user (server-side, Admin SDK — the desktop refuses to
    // operate while blocked; the admin unblocks from the panel).
    try {
      await db.collection('users').doc(uid).set(
        {
          blocked: true,
          blockReason: 'quota-abuse',
          blockedAt: new Date(now).toISOString(),
          blockDetails: { tier, ...details },
        },
        { merge: true },
      )
      blocked++
      alerts.push(`• ${email || uid} (${tier}): ${violations.join(' · ')}`)
    } catch (e) {
      console.warn('[audit] block write failed:', uid, e)
    }
  }

  if (alerts.length > 0) {
    await sendPurgeTelegramAlert(
      `🚫 חריגת-מכסה — נחסמו ${blocked} משתמשים (עקפו את מערכת המכסות):\n\n${alerts.join('\n')}\n\nלבדיקה/שחרור: פאנל הניהול → משתמשים.`,
    )
  }
  return { ran: true, scanned, blocked }
}

/** Does this user currently have access (so we must NOT purge)? Mirrors
 *  the server's isUserPro (admin email + role + subscription + trial +
 *  active key). Throws bubble up; the caller treats any error as
 *  "uncertain → skip", so a Firestore blip never deletes. */
async function userHasAccess(
  db: ReturnType<typeof getFirestore>,
  uid: string,
): Promise<boolean> {
  const userSnap = await db.collection('users').doc(uid).get()
  if (userSnap.exists) {
    const u = userSnap.data() as Record<string, unknown>
    if (PURGE_ADMIN_EMAILS.has(String(u.email || '').toLowerCase())) return true
    if (u.role === 'admin') return true
    // ANY active paid tier keeps access — not just the legacy 'pro'. Before the
    // Free/Basic/Pro/Ultra migration this only knew 'pro', so basic AND ultra
    // subscribers were wrongly treated as lapsed → warned + their rounds queued
    // for deletion. (An admin-granted Basic has no productKey, so this user-doc
    // check is the ONLY thing standing between them and data loss.)
    {
      const sub = String(u.subscription || '').toLowerCase()
      if (sub === 'basic' || sub === 'pro' || sub === 'ultra') return true
    }
    if (u.trialStatus === 'approved' && u.trialExpiresAt) {
      const ts = new Date(String(u.trialExpiresAt)).getTime()
      if (Number.isFinite(ts) && ts > Date.now()) return true
    }
  }
  const keySnap = await db
    .collection('productKeys')
    .where('redeemedBy', '==', uid)
    .limit(20)
    .get()
  // Any live key will do: an old one beside it must never get files deleted.
  for (const d of keySnap.docs) {
    const k = d.data() as Record<string, unknown>
    if (!k.expiresAt) return true
    const exp = new Date(String(k.expiresAt)).getTime()
    if (!Number.isFinite(exp)) return true
    if (exp > Date.now()) return true
    if (
      k.subscriptionStatus === 'active' &&
      Date.now() - exp <= 24 * 60 * 60 * 1000
    ) {
      return true
    }
  }
  return false
}

/** Global beta mode → everyone has Pro, so we must not purge anyone.
 *  Fail-SAFE: a read error returns true (treat as beta-on) so we never
 *  delete during a Firestore hiccup. */
async function isBetaOn(db: ReturnType<typeof getFirestore>): Promise<boolean> {
  try {
    const cfg = await db.collection('appConfig').doc('global').get()
    return cfg.exists && cfg.data()?.betaMode === true
  } catch {
    return true
  }
}

async function runStoragePurgeSweep(
  db: ReturnType<typeof getFirestore>,
): Promise<{
  ran: boolean
  warned1: number
  warned2: number
  purged: number
  skipped: number
  reason?: string
}> {
  const r2 = getR2OrNull()
  if (!r2) {
    return { ran: false, warned1: 0, warned2: 0, purged: 0, skipped: 0, reason: 'R2 not configured' }
  }
  if (await isBetaOn(db)) {
    return { ran: false, warned1: 0, warned2: 0, purged: 0, skipped: 0, reason: 'beta mode on' }
  }

  // Candidate users = owners of at least one active R2 round.
  const roundsSnap = await db
    .collection('revisionProjects')
    .where('status', '==', 'active')
    .get()
  const byOwner = new Map<
    string,
    Array<{ id: string; r2Key: string; videoSizeBytes: number }>
  >()
  for (const d of roundsSnap.docs) {
    const r = d.data() as {
      ownerUid?: string
      r2Key?: string
      videoSizeBytes?: number
    }
    if (!r.ownerUid || !r.r2Key) continue
    const arr = byOwner.get(r.ownerUid) || []
    arr.push({
      id: d.id,
      r2Key: r.r2Key,
      videoSizeBytes: Number(r.videoSizeBytes) || 0,
    })
    byOwner.set(r.ownerUid, arr)
  }

  const now = Date.now()
  const graceMs = PURGE_GRACE_DAYS * 86_400_000
  const finalWarnMs = PURGE_FINAL_WARN_DAYS * 86_400_000
  let warned1 = 0
  let warned2 = 0
  let purged = 0
  let skipped = 0

  for (const [uid, rounds] of byOwner) {
    try {
      const userRef = db.collection('users').doc(uid)
      const userSnap = await userRef.get()
      const user = (userSnap.data() as Record<string, unknown>) || {}

      if (await userHasAccess(db, uid)) {
        // Has access (or came back) — cancel any running countdown.
        if (user.filesPurgeAt) {
          await userRef.update({
            filesPurgeAt: null,
            purgeWarn1SentAt: null,
            purgeWarn2SentAt: null,
          })
        }
        skipped++
        continue
      }

      // No access. We must have an email to warn before deleting.
      const email = String(user.email || '').trim()
      if (!email) {
        skipped++
        continue
      }

      // Which copy to use — a paid user always has a productKey; a
      // trial-only user doesn't.
      let purgeKind: 'subscription' | 'trial' = 'subscription'
      try {
        const k = await db
          .collection('productKeys')
          .where('redeemedBy', '==', uid)
          .limit(1)
          .get()
        if (k.empty && user.trialStatus) purgeKind = 'trial'
      } catch {
        /* default to subscription copy on lookup error */
      }

      const purgeAt = user.filesPurgeAt
        ? Date.parse(String(user.filesPurgeAt))
        : NaN

      if (!Number.isFinite(purgeAt)) {
        // First detection — start the countdown + warning #1.
        const at = now + graceMs
        await sendPurgeWarningEmail(email, new Date(at), false, purgeKind)
        await userRef.update({
          filesPurgeAt: new Date(at).toISOString(),
          purgeWarn1SentAt: new Date(now).toISOString(),
          purgeWarn2SentAt: null,
        })
        warned1++
        continue
      }

      if (now >= purgeAt) {
        // Grace elapsed → delete every R2 video + its note media.
        //
        // SAFETY INVARIANT: only ever delete objects whose key sits under
        // THIS user's own `${uid}/` prefix. Every real key is
        // `${uid}/videos/…` or `${uid}/notes/…`, so this passes all
        // legit files and makes it impossible for a corrupted pointer to
        // ever touch another customer's file.
        //
        // ROBUSTNESS: a round is archived only after ALL of its objects
        // are confirmed deleted, so a transient failure leaves it active
        // to be retried; and we clear the 14-day countdown only on a
        // fully-clean purge — a failure therefore never grants a fresh
        // 14 days nor silently leaves a file behind.
        const ownsKey = (key: unknown): key is string =>
          typeof key === 'string' && key.startsWith(`${uid}/`)
        let allDeleted = true
        for (const rd of rounds) {
          try {
            if (!ownsKey(rd.r2Key)) {
              console.warn(
                `[purge] r2Key "${rd.r2Key}" is not under ${uid}/ — refusing to delete`,
              )
              allDeleted = false
              continue
            }
            await r2Delete(r2, rd.r2Key)
            const notesSnap = await db
              .collection('revisionProjects')
              .doc(rd.id)
              .collection('notes')
              .get()
            for (const n of notesSnap.docs) {
              const nd = n.data() as {
                screenshotR2Key?: string
                audioR2Key?: string
              }
              if (ownsKey(nd.screenshotR2Key)) {
                await r2Delete(r2, nd.screenshotR2Key)
              }
              if (ownsKey(nd.audioR2Key)) {
                await r2Delete(r2, nd.audioR2Key)
              }
              // Delete the note/comment/correction document itself too —
              // not just its media — so nothing of the round is left.
              await n.ref.delete()
            }
            // Every object + note for this round is gone — now delete the
            // round document itself (full delete, not just archive).
            await db.collection('revisionProjects').doc(rd.id).delete()
          } catch (err) {
            allDeleted = false
            console.warn(`[purge] round ${rd.id} for ${uid} failed:`, err)
          }
        }
        if (allDeleted) {
          // Clean up the user's project containers (revisionGroups). A
          // group is deleted only if it has NO active rounds left — so a
          // group that still holds a Drive-backed round (which we never
          // touch) is preserved, while a group whose rounds were all
          // purged is removed so no empty project lingers.
          try {
            const groupsSnap = await db
              .collection('revisionGroups')
              .where('ownerUid', '==', uid)
              .get()
            for (const g of groupsSnap.docs) {
              const remaining = await db
                .collection('revisionProjects')
                .where('groupId', '==', g.id)
                .get()
              const hasActive = remaining.docs.some(
                (d) => (d.data() as { status?: string }).status === 'active',
              )
              if (!hasActive) await g.ref.delete()
            }
          } catch (err) {
            console.warn(`[purge] group cleanup for ${uid} failed:`, err)
          }
          await userRef.update({
            storageUsedBytes: 0,
            filesPurgeAt: null,
            purgeWarn1SentAt: null,
            purgeWarn2SentAt: null,
            filesPurgedAt: new Date(now).toISOString(),
          })
          // Owner alert — how many rounds + how much was freed.
          const freedGb = (
            rounds.reduce((s, r) => s + (r.videoSizeBytes || 0), 0) /
            1_073_741_824
          ).toFixed(2)
          await sendPurgeTelegramAlert(
            `🗑️ מחיקת קבצים אוטומטית\n` +
              `משתמש: ${email}\n` +
              `סיבה: ${purgeKind === 'trial' ? 'ניסיון שהסתיים' : 'מנוי שפג'}\n` +
              `נמחקו ${rounds.length} סבבים · ${freedGb}GB`,
          )
          purged++
        } else {
          // Some object didn't delete. Do NOT reset the countdown — that
          // would restart the 14-day grace. Leaving filesPurgeAt in the
          // past makes the next daily run retry the remaining rounds
          // straight away (re-deleting an already-gone object is a
          // harmless no-op), so nothing that should be deleted lingers.
          skipped++
        }
        continue
      }

      // Within the grace window — send the final warning once.
      if (now >= purgeAt - finalWarnMs && !user.purgeWarn2SentAt) {
        await sendPurgeWarningEmail(email, new Date(purgeAt), true, purgeKind)
        await userRef.update({ purgeWarn2SentAt: new Date(now).toISOString() })
        warned2++
        continue
      }

      skipped++
    } catch (err) {
      console.warn(`[purge] skipping ${uid} (error):`, err)
      skipped++
    }
  }

  console.info(
    `[cron/purge] warned1=${warned1} warned2=${warned2} purged=${purged} skipped=${skipped}`,
  )
  return { ran: true, warned1, warned2, purged, skipped }
}

async function sendPurgeWarningEmail(
  to: string,
  purgeAt: Date,
  isFinal: boolean,
  kind: 'subscription' | 'trial',
): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const { subject, html } = mails.purge({ trial: kind === 'trial', last: isFinal, days: daysUntil(purgeAt), date: formatExpiryHebrew(purgeAt) })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to,
    subject,
    html,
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

const reminder = (a: { url: string; until: string; days: number; tier?: string | null; linkDays: number }): Mail => {
  const left = a.days === 1 ? 'יום אחד' : `${a.days} ימים`
  const name = a.tier && PLAN[String(a.tier).toLowerCase()] ? `מנוי ${planPlain(a.tier)}` : 'המנוי'
  const shown = a.tier && PLAN[String(a.tier).toLowerCase()] ? `מנוי ${plan(a.tier)}` : 'המנוי'
  return {
    subject: `${name} שלכם מסתיים בעוד ${left} · פריימליין`,
    html: frame({
      title: `${shown} שלכם מסתיים בעוד ${left}`,
      peek: 'חידוש בלחיצה אחת, והמפתח נשאר אותו דבר.',
      body:
        text('חידוש מאריך את התוקף של המפתח שכבר יש לכם. אין מה לעדכן בתוכנה.') +
        sum('בתוקף עד', ltr(esc(a.until))) +
        button(esc(a.url), 'חידוש המנוי') +
        small('לא רוצים להמשיך? אין צורך לעשות שום דבר, המנוי מסתיים מעצמו.') +
        small(`הקישור תקף ל־${esc(a.linkDays)} ימים. הכפתור לא עובד? העתיקו אותו לדפדפן:<br><span dir="ltr" style="display:block;margin-top:6px;font-size:12px;line-height:1.5;word-break:break-all;text-align:left;">${esc(a.url)}</span>`),
    }),
  }
}
const yearly = (a: { year: number; charges: { date: string; amount: number; currency: string }[]; totals: { amount: number; currency: string }[] }): Mail => ({
  subject: `סיכום החיובים שלכם לשנת ${a.year} · פריימליין`,
  html: frame({
    title: `סיכום החיובים לשנת ${ltr(esc(a.year))}`,
    body:
      text(`אלה כל החיובים על המנוי שלכם לפריימליין במהלך ${ltr(esc(a.year))}. אנחנו שולחים את הסיכום פעם בשנה, לפי חוק הגנת הצרכן.`) +
      rows(a.charges.map((c) => [ltr(esc(c.date)), money(c.amount, c.currency)] as const)) +
      sum('סה״כ', a.totals.map((t) => money(t.amount, t.currency)).join(' + ')) +
      small(`לניהול או לביטול המנוי: ${link(`${SITE}/account`, 'החשבון שלי')}.`),
  }),
})
const purge = (a: { trial: boolean; last: boolean; days: number; date: string }): Mail => {
  const left = a.days === 1 ? 'יום אחד' : `${a.days} ימים`
  return {
    subject: a.last ? `סבבי התיקונים שלכם יימחקו בעוד ${left} · פריימליין` : `הגישה הסתיימה, והסבבים יימחקו בעוד ${left} · פריימליין`,
    html: frame({
      title: `סבבי התיקונים שלכם יימחקו בעוד ${left}`,
      peek: `${a.trial ? 'שדרוג' : 'חידוש'} לפני ${esc(a.date)} שומר את הכול.`,
      body:
        text(`${a.trial ? 'שבוע הניסיון שלכם בפריימליין הסתיים' : 'המנוי שלכם לפריימליין הסתיים'}, ואין יותר גישה לסבבים שהעליתם.`) +
        sum('תאריך המחיקה', ltr(esc(a.date)), 'הסרטונים, התמונות וההקלטות, לצמיתות') +
        text(`${a.trial ? 'שדרוג למנוי' : 'חידוש המנוי'} לפני התאריך הזה שומר את כל הסבבים.`) +
        button(`${SITE}/buy`, a.trial ? 'שדרוג ושמירת הסבבים' : 'חידוש ושמירת הסבבים') +
        small('לא רוצים להמשיך? אין צורך לעשות שום דבר, הסבבים יימחקו לבד בתאריך הזה.'),
    }),
  }
}
return { reminder, yearly, purge }
})()
/* /mails */
