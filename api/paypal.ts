import type { VercelRequest, VercelResponse } from '@vercel/node'
import crypto from 'node:crypto'
import { initializeApp, cert, getApps, type App } from 'firebase-admin/app'
import { getDatabaseWithUrl } from 'firebase-admin/database'
import {
  getFirestore,
  FieldValue,
  FieldPath,
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore'
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import nodemailer from 'nodemailer'
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server'

// ─── Inlined PayPal + Firebase helpers ──────────────────────────
//
// IMPORTANT — DO NOT REFACTOR THESE INTO A SHARED HELPER MODULE.
// Earlier versions imported them from `./_paypal` and then from
// `../api-lib/paypal` (outside api/). Both setups built cleanly and
// type-checked, but at runtime caused FUNCTION_INVOCATION_FAILED.
// Vercel's per-function bundler doesn't reliably include helper
// modules imported via relative paths from api/ in every shape.
// Keeping them inline here is the only configuration we've
// confirmed works in production. capture.ts and pricing.ts each
// keep their own copy of loadCurrentPricing for the same reason.
//
// If you change anything below, also update the corresponding copy
// in capture.ts (loadCurrentPricing only).

const PAYPAL_BASE =
  (process.env.PAYPAL_ENV || 'live') === 'sandbox'
    ? 'https://api-m.sandbox.paypal.com'
    : 'https://api-m.paypal.com'

let firebaseApp: App | null = null
function getFirebase(): App {
  if (firebaseApp) return firebaseApp
  // By name: Preframe's database is a second, named app (handlePreframe), never this one.
  const existing = getApps().find((a) => a.name === '[DEFAULT]')
  if (existing) {
    firebaseApp = existing
    return firebaseApp
  }
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT env var not set')
  firebaseApp = initializeApp({ credential: cert(JSON.parse(raw)) })
  return firebaseApp
}
function getDb(): Firestore {
  return getFirestore(getFirebase())
}

let cachedToken: { value: string; expiresAt: number } | null = null
async function paypalAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) {
    return cachedToken.value
  }
  const clientId = process.env.PAYPAL_CLIENT_ID
  const secret = process.env.PAYPAL_CLIENT_SECRET
  if (!clientId || !secret) {
    throw new Error('PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET not set')
  }
  const auth = Buffer.from(`${clientId.trim()}:${secret.trim()}`).toString('base64')
  const r = await fetch(`${PAYPAL_BASE}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  })
  if (!r.ok) {
    const text = await r.text().catch(() => '<no body>')
    throw new Error(`PayPal auth failed: ${r.status} — ${text.slice(0, 200)}`)
  }
  const json = (await r.json()) as { access_token: string; expires_in: number }
  cachedToken = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 }
  return json.access_token
}

async function paypalCall<T = unknown>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  // Subscriptions and payments that live at PayMe are answered from there.
  const viaPayme = await paymeAdapter(method, path, body, extraHeaders)
  if (viaPayme) return viaPayme.value as T
  const token = await paypalAccessToken()
  const r = await fetch(`${PAYPAL_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(extraHeaders || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  if (r.status === 204) return undefined as T
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  if (!r.ok) {
    // PayPal error responses for v1/v2 follow:
    //   { name, message, details: [{ issue, description }, ...], debug_id }
    // The `message` is human-readable but generic ("could not be
    // performed"); the SPECIFIC error code lives in `details[].issue`
    // (e.g. SUBSCRIPTION_STATUS_INVALID, RESOURCE_NOT_FOUND). We
    // surface both — the issue codes are what callers grep for to
    // distinguish recoverable errors (e.g. "already cancelled") from
    // genuine failures.
    let summary: string = text.slice(0, 200)
    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as {
        message?: string
        name?: string
        details?: Array<{ issue?: string; description?: string }>
      }
      const issues = (obj.details || [])
        .map((d) => d.issue)
        .filter((x): x is string => typeof x === 'string' && x.length > 0)
      const parts: string[] = []
      if (obj.message) parts.push(obj.message)
      if (issues.length > 0) parts.push(`[${issues.join(',')}]`)
      else if (obj.name) parts.push(`[${obj.name}]`)
      if (parts.length > 0) summary = parts.join(' ')
    }
    throw new Error(`PayPal ${method} ${path} failed: ${r.status} — ${summary}`)
  }
  return parsed as T
}

/* ─────────────────────────────────────────────────────────────
 *  Subscription expiry math — calendar-aware
 *
 *  Earlier the code used `+ planDays * 86_400_000` (i.e. 30 or 365
 *  literal days) to compute the next expiry. PayPal, however, bills
 *  by CALENDAR month — same day next month — which is 30 OR 31
 *  days depending on the month (and 28/29 for February). The day-
 *  count math drifted: a subscription that started May 21 would
 *  expire June 20 in our system but PayPal would only charge it on
 *  June 21. That 1-day gap is when the user has no Pro access even
 *  though their subscription is still active in PayPal — a real
 *  bug.
 *
 *  These helpers do the calendar-correct addition:
 *    - planDays === 30  → addMonths(date, 1)
 *    - planDays === 365 → addMonths(date, 12)
 *    - any other value  → fall back to literal days (admin-grant
 *                         path uses arbitrary day counts and
 *                         genuinely means "X calendar days").
 *
 *  Native Date.setMonth wraps month overflow safely (Aug 31 +
 *  1 month → Oct 1, not "Sep 31"), which matches PayPal's edge-
 *  case behaviour for subscriptions started on the 31st.
 * ───────────────────────────────────────────────────────────── */
function addCalendarSubscriptionPeriod(from: Date, planDays: number): Date {
  const result = new Date(from)
  if (planDays === 30) {
    result.setMonth(result.getMonth() + 1)
    return result
  }
  if (planDays === 365) {
    result.setMonth(result.getMonth() + 12)
    return result
  }
  // Fallback for non-subscription day counts (e.g. 7-day admin grant,
  // 7-day trial): use literal day arithmetic, which is what the
  // caller actually means in those cases.
  result.setTime(result.getTime() + planDays * 86_400_000)
  return result
}

/** Grace window for the "is this key still valid right now" check.
 *  Lets a key remain functional for this many hours past its
 *  expiresAt — but ONLY when subscriptionStatus is 'active' (so
 *  PayPal still believes the subscription is live and intends to
 *  charge or retry).
 *
 *  Covers two real-world scenarios:
 *    1. Webhook delay — PayPal charged on time but their webhook
 *       hasn't reached us yet (usually seconds, but can be hours
 *       under load on PayPal's side).
 *    2. PayPal retry window — initial recurring charge failed, but
 *       PayPal will retry over the next 1-3 days. Subscription
 *       status stays 'active' during retries; we don't want to
 *       lock the buyer out while they have a real chance of the
 *       charge succeeding.
 *
 *  24h is generous enough to cover both without being so long it
 *  hides a genuinely-cancelled subscription (a CANCELLED webhook
 *  flips status to 'cancelled' and the grace stops applying
 *  immediately). */
const SUBSCRIPTION_GRACE_HOURS = 24
const SUBSCRIPTION_GRACE_MS = SUBSCRIPTION_GRACE_HOURS * 3_600_000

/** True when this key represents a still-usable Pro entitlement,
 *  accounting for the grace window described above. Centralises
 *  the "is the user Pro right now" decision so frontends + cron
 *  jobs + the AccountPage all agree on the answer. */
function isProEntitlementActive(args: {
  expiresAt: string | undefined | null
  subscriptionStatus: string | undefined | null
}): boolean {
  if (!args.expiresAt) return false
  const expMs = Date.parse(args.expiresAt)
  if (!Number.isFinite(expMs)) return false
  const now = Date.now()
  if (expMs > now) return true
  // Past expiry: only still valid if PayPal still considers the
  // subscription active AND we're within the grace window.
  if (args.subscriptionStatus === 'active') {
    return now - expMs <= SUBSCRIPTION_GRACE_MS
  }
  return false
}

const PRICING_DEFAULTS_LOCAL = {
  monthly: { regular: 9, sale: null as number | null },
  yearly: { regular: 60, sale: null as number | null },
  currency: 'ILS',
}
interface LivePricingLocal {
  monthly: { regular: number; sale: number | null }
  yearly: { regular: number; sale: number | null }
  currency: string
  saleLabel?: string
}
async function loadCurrentPricing(): Promise<LivePricingLocal> {
  try {
    const db = getDb()
    const snap = await db.collection('appConfig').doc('pricing').get()
    if (!snap.exists) return { ...PRICING_DEFAULTS_LOCAL }
    const data = snap.data() as {
      monthly?: { regular?: unknown; sale?: unknown }
      yearly?: { regular?: unknown; sale?: unknown }
      currency?: unknown
      saleLabel?: unknown
    }
    const numOr = (v: unknown, fallback: number): number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback
    const numOrNull = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
    return {
      monthly: {
        regular: numOr(data.monthly?.regular, PRICING_DEFAULTS_LOCAL.monthly.regular),
        sale: numOrNull(data.monthly?.sale),
      },
      yearly: {
        regular: numOr(data.yearly?.regular, PRICING_DEFAULTS_LOCAL.yearly.regular),
        sale: numOrNull(data.yearly?.sale),
      },
      currency:
        typeof data.currency === 'string' && data.currency
          ? data.currency
          : PRICING_DEFAULTS_LOCAL.currency,
      saleLabel:
        typeof data.saleLabel === 'string' && data.saleLabel.trim()
          ? data.saleLabel.trim()
          : undefined,
    }
  } catch (err) {
    console.error('[paypal] loadCurrentPricing failed:', err)
    return { ...PRICING_DEFAULTS_LOCAL }
  }
}

/** STRICT pricing load for the BUY path (display + actual charge).
 *
 *  Unlike loadCurrentPricing (which falls back to PRICING_DEFAULTS_LOCAL
 *  so admin tooling never breaks), this returns null on ANY problem:
 *  the appConfig/pricing doc is missing, Firestore is unreachable, or
 *  the stored numbers aren't valid positive prices. The /buy page and
 *  create-subscription use this so we NEVER show or charge a hardcoded
 *  price — the amount comes net from the database, and if we can't
 *  confirm it, checkout is blocked instead of falling back to 9/60. */
async function loadCurrentPricingStrict(): Promise<LivePricingLocal | null> {
  try {
    const db = getDb()
    const snap = await db.collection('appConfig').doc('pricing').get()
    if (!snap.exists) return null
    const data = snap.data() as {
      monthly?: { regular?: unknown; sale?: unknown }
      yearly?: { regular?: unknown; sale?: unknown }
      currency?: unknown
      saleLabel?: unknown
    }
    const pos = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
    const monthlyRegular = pos(data.monthly?.regular)
    const yearlyRegular = pos(data.yearly?.regular)
    const currency =
      typeof data.currency === 'string' && data.currency ? data.currency : null
    // A real, sellable price requires both regular prices + a currency.
    if (monthlyRegular === null || yearlyRegular === null || !currency) {
      return null
    }
    return {
      monthly: { regular: monthlyRegular, sale: pos(data.monthly?.sale) },
      yearly: { regular: yearlyRegular, sale: pos(data.yearly?.sale) },
      currency,
      saleLabel:
        typeof data.saleLabel === 'string' && data.saleLabel.trim()
          ? data.saleLabel.trim()
          : undefined,
    }
  } catch (err) {
    console.error('[paypal] loadCurrentPricingStrict failed:', err)
    return null
  }
}

const PAYPAL_PRODUCT_DOC = 'paypal'

/** The name buyers see on PayPal: the checkout header, and the product +
 *  plan names in PayPal's own "you subscribed" / receipt emails. Safe to
 *  change — getOrCreateTierProduct mints fresh products when the name it
 *  stored no longer matches, and existing subscriptions keep their plans. */
const PAYPAL_BRAND = 'פריימליין'

// Legacy single product from before tiers — every plan hung off it, so PayPal
// told every buyer they bought "Pro". Only the old appConfig/pricing slot sync
// (handleSyncPlans) still uses it; purchases go through the per-tier products.
const PAYPAL_PRODUCT_NAME = 'ניהול הורדות פלוס Pro'
const PAYPAL_PRODUCT_DESCRIPTION =
  'Subscription to the Pro tier of Download Manager Plus desktop application'

/** One PayPal product per paid tier, named after it, so PayPal names the plan
 *  the buyer actually bought. Stored in appConfig/paypal.tierProducts as
 *  { id, name }; a stored name that differs from the current one (brand
 *  rename) mints a new product instead of reusing the old. */
function tierProductName(tier: TierS): string {
  return `${PAYPAL_BRAND} ${TIER_LABEL_S[tier]}`
}

async function getOrCreateTierProduct(tier: TierS): Promise<string> {
  const db = getDb()
  const ref = db.collection('appConfig').doc(PAYPAL_PRODUCT_DOC)
  const snap = await ref.get()
  const name = tierProductName(tier)
  const stored = (
    snap.data() as { tierProducts?: Record<string, { id?: string; name?: string }> } | undefined
  )?.tierProducts?.[tier]
  if (stored?.id && stored.name === name) return stored.id
  const created = await paypalCall<{ id: string }>('POST', '/v1/catalogs/products', {
    name,
    description: `מנוי ${TIER_LABEL_S[tier]} לתוכנת ${PAYPAL_BRAND}`,
    type: 'SERVICE',
    category: 'SOFTWARE',
  })
  await ref.set({ tierProducts: { [tier]: { id: created.id, name } } }, { merge: true })
  return created.id
}

/** Plan name shown to the buyer: brand + tier + billing cycle. The amount
 *  lives in the plan's pricing (PayPal prints it), not in the name. */
function tierPlanName(tier: TierS, interval: 'monthly' | 'yearly'): string {
  return `${tierProductName(tier)} · ${interval === 'monthly' ? 'מנוי חודשי' : 'מנוי שנתי'}`
}

async function getOrCreateProduct(): Promise<string> {
  const db = getDb()
  const ref = db.collection('appConfig').doc(PAYPAL_PRODUCT_DOC)
  const snap = await ref.get()
  if (snap.exists) {
    const data = snap.data() as { productId?: string }
    if (data.productId) return data.productId
  }
  const created = await paypalCall<{ id: string }>('POST', '/v1/catalogs/products', {
    name: PAYPAL_PRODUCT_NAME,
    description: PAYPAL_PRODUCT_DESCRIPTION,
    type: 'SERVICE',
    category: 'SOFTWARE',
  })
  await ref.set({ productId: created.id }, { merge: true })
  return created.id
}

async function createPaypalPlan(args: {
  productId: string
  /** Full plan name as PayPal shows it to the buyer. */
  name: string
  amount: number
  currency: string
  interval: 'monthly' | 'yearly'
  /** When set, `amount` becomes the RECURRING price and this is the
   *  one-cycle introductory (paid-trial) price — a "first period only"
   *  coupon. The buyer pays introAmount for cycle 1, then `amount`
   *  every cycle after. */
  introAmount?: number
}): Promise<string> {
  const frequency =
    args.interval === 'monthly'
      ? { interval_unit: 'MONTH', interval_count: 1 }
      : { interval_unit: 'YEAR', interval_count: 1 }
  // Intro plans get TWO cycles: a paid TRIAL cycle (1×, discounted)
  // then the standard REGULAR cycle (∞, full price). Plain plans keep
  // the single REGULAR cycle.
  const billing_cycles =
    args.introAmount != null
      ? [
          {
            frequency,
            tenure_type: 'TRIAL',
            sequence: 1,
            total_cycles: 1,
            pricing_scheme: {
              fixed_price: {
                value: args.introAmount.toFixed(2),
                currency_code: args.currency,
              },
            },
          },
          {
            frequency,
            tenure_type: 'REGULAR',
            sequence: 2,
            total_cycles: 0,
            pricing_scheme: {
              fixed_price: {
                value: args.amount.toFixed(2),
                currency_code: args.currency,
              },
            },
          },
        ]
      : [
          {
            frequency,
            tenure_type: 'REGULAR',
            sequence: 1,
            total_cycles: 0,
            pricing_scheme: {
              fixed_price: {
                value: args.amount.toFixed(2),
                currency_code: args.currency,
              },
            },
          },
        ]
  const created = await paypalCall<{ id: string; status?: string }>(
    'POST',
    '/v1/billing/plans',
    {
      product_id: args.productId,
      name: args.name,
      description: `${args.amount} ${args.currency} ${args.interval === 'monthly' ? 'per month' : 'per year'}`,
      // Explicitly create in ACTIVE state so the plan is ready for
      // subscriptions immediately. Without this PayPal's default
      // varies (sometimes ACTIVE, sometimes CREATED depending on
      // account settings) — and then calling /activate on an
      // already-ACTIVE plan returns 422 ("semantically incorrect").
      status: 'ACTIVE',
      billing_cycles,
      payment_preferences: {
        auto_bill_outstanding: true,
        payment_failure_threshold: 1,
        setup_fee_failure_action: 'CANCEL',
      },
      taxes: undefined,
    },
  )
  // Belt-and-suspenders: if the plan came back in CREATED state
  // anyway (some PayPal accounts ignore the status field on create),
  // try to activate it. 422 here = already ACTIVE = we're done.
  if (created.status !== 'ACTIVE') {
    await activatePaypalPlan(created.id)
  }
  return created.id
}

/**
 * Flip a plan to ACTIVE. Idempotent — a 422 from PayPal means the
 * plan is already active, which is success from our perspective.
 *
 * Used in two places:
 *   1. As a belt-and-suspenders step after createPaypalPlan, for
 *      accounts where the create-with-status=ACTIVE field is
 *      silently ignored.
 *   2. When reusing a previously-deactivated plan from the catalog
 *      (e.g. price oscillated back to a value we already minted a
 *      plan for in the past). The plan still exists on PayPal in
 *      INACTIVE state; we just toggle it back on.
 *
 * Any error other than 422 propagates — including 404 / RESOURCE_NOT_FOUND
 * when the plan was deleted from PayPal manually. The catalog-reuse
 * code uses that signal to drop a stale entry and recreate.
 */
async function activatePaypalPlan(planId: string): Promise<void> {
  try {
    await paypalCall('POST', `/v1/billing/plans/${planId}/activate`, {})
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('422')) {
      // Already ACTIVE — that's the desired state, so success.
      return
    }
    throw err
  }
}

async function deactivatePaypalPlan(planId: string): Promise<void> {
  try {
    await paypalCall('POST', `/v1/billing/plans/${planId}/deactivate`, {})
  } catch (err) {
    console.warn(
      `[paypal] deactivatePlan ${planId} failed (ignoring):`,
      err instanceof Error ? err.message : err,
    )
  }
}

async function verifyWebhookSignature(args: {
  webhookId: string
  transmissionId: string
  transmissionTime: string
  certUrl: string
  authAlgo: string
  transmissionSig: string
  body: unknown
}): Promise<boolean> {
  try {
    const r = await paypalCall<{ verification_status: string }>(
      'POST',
      '/v1/notifications/verify-webhook-signature',
      {
        auth_algo: args.authAlgo,
        cert_url: args.certUrl,
        transmission_id: args.transmissionId,
        transmission_sig: args.transmissionSig,
        transmission_time: args.transmissionTime,
        webhook_id: args.webhookId,
        webhook_event: args.body,
      },
    )
    return r.verification_status === 'SUCCESS'
  } catch (err) {
    console.error('[paypal] webhook signature verify call failed:', err)
    return false
  }
}

interface PlanSetForPricing {
  monthlyRegularPlanId: string
  monthlySalePlanId: string | null
  yearlyRegularPlanId: string
  yearlySalePlanId: string | null
}

/**
 *  Sync the four pricing "slots" (monthly regular/sale, yearly
 *  regular/sale) to PayPal Plans.
 *
 *  Two-layer storage in `appConfig/pricing`:
 *
 *    - `paypalPlans`: which planId is currently bound to each slot.
 *      The fast-path lookup the admin save flow + buy flow consult.
 *
 *    - `paypalPlansCatalog`: a price index — every plan we've ever
 *      created, keyed by `"interval:amount:currency"` (e.g.
 *      "monthly:9.00:ILS"). On a price change, instead of always
 *      minting a fresh plan, we check the catalog first. If we've
 *      previously created a plan at that exact (interval, amount,
 *      currency) combo we re-activate it (PayPal allows toggling)
 *      and reuse — avoiding the case where oscillating 9 → 5 → 9
 *      leaves three plans on PayPal when two would suffice.
 *
 *  Why a catalog and not a query against PayPal's list-plans:
 *    list-plans is paginated and rate-limited; the catalog is a
 *    single Firestore read. PayPal stays source-of-truth for plan
 *    *status* — if a catalog entry points to a plan PayPal no
 *    longer knows about (manually deleted from the dashboard), the
 *    activate call returns 404 and we drop the stale entry and
 *    recreate.
 */
type CatalogEntry = {
  planId: string
  amount: number
  interval: 'monthly' | 'yearly'
  currency: string
}

function catalogKey(interval: 'monthly' | 'yearly', amount: number, currency: string): string {
  return `${interval}:${amount.toFixed(2)}:${currency}`
}

/**
 *  Crawl PayPal's billing-plans list for our product and merge any
 *  plans we don't already track into the in-memory catalog.
 *
 *  Why this exists: when the catalog field was introduced, the
 *  account already had a bunch of historical plans (deactivated
 *  9 ILS, 5 ILS, etc.). Those plans don't appear in any current
 *  `paypalPlans` slot, so the catalog backfill-from-slots step
 *  misses them — and `reuseOrCreate` ends up minting a third 9 ILS
 *  plan when the price oscillates back. This crawl plugs the gap
 *  by asking PayPal "what do you actually have?" once per sync.
 *
 *  The crawl is bounded (5 pages × 20 = 100 plans max) so a runaway
 *  account doesn't blow the 60 s function budget. For each candidate
 *  we first try to extract price + interval from the plan's
 *  description string (which createPaypalPlan writes in a known
 *  format) — that avoids a GET per plan when our own plans
 *  dominate. Only if description parsing fails do we GET the full
 *  plan to read billing_cycles.
 */
function parsePlanFromDescription(
  desc: string | undefined,
  currency: string,
): { interval: 'monthly' | 'yearly'; amount: number } | null {
  if (!desc) return null
  // Format we write in createPaypalPlan: "9 ILS per month" /
  // "100 ILS per year" (with optional decimals).
  const m = desc.match(/^(\d+(?:\.\d+)?)\s+([A-Z]{3})\s+per\s+(month|year)$/i)
  if (!m) return null
  if (m[2].toUpperCase() !== currency) return null
  const amount = parseFloat(m[1])
  if (!Number.isFinite(amount)) return null
  return {
    interval: m[3].toLowerCase() === 'month' ? 'monthly' : 'yearly',
    amount,
  }
}

async function backfillCatalogFromPayPal(
  catalog: Record<string, CatalogEntry>,
  productId: string,
  currency: string,
): Promise<void> {
  // Discover every plan PayPal has for this product. We need the
  // full set (not just first match) so we can identify duplicates
  // and deactivate the extras.
  type Discovered = {
    id: string
    interval: 'monthly' | 'yearly'
    amount: number
    status: string | undefined
  }
  const discovered: Discovered[] = []

  for (let page = 1; page <= 5; page++) {
    let listResp: {
      plans?: Array<{
        id: string
        status?: string
        description?: string
      }>
      total_pages?: number
    } = {}
    try {
      listResp = await paypalCall<typeof listResp>(
        'GET',
        `/v1/billing/plans?product_id=${encodeURIComponent(productId)}&page_size=20&page=${page}&total_required=true`,
      )
    } catch (err) {
      console.warn(`[paypal/backfill] list page ${page} failed (continuing):`, err)
      return
    }
    const plans = listResp.plans ?? []
    if (plans.length === 0) break

    for (const plan of plans) {
      // Fast path: parse from description.
      let parsed = parsePlanFromDescription(plan.description, currency)

      // Slow path: GET full plan for billing_cycles.
      if (!parsed) {
        let detail: {
          billing_cycles?: Array<{
            frequency?: { interval_unit?: string; interval_count?: number }
            pricing_scheme?: {
              fixed_price?: { value?: string; currency_code?: string }
            }
          }>
        } = {}
        try {
          detail = await paypalCall<typeof detail>(
            'GET',
            `/v1/billing/plans/${plan.id}`,
          )
        } catch (err) {
          console.warn(`[paypal/backfill] get plan ${plan.id} failed (skipping):`, err)
          continue
        }
        const cycle = detail.billing_cycles?.[0]
        if (!cycle) continue
        const intervalUnit = cycle.frequency?.interval_unit
        const intervalCount = cycle.frequency?.interval_count ?? 1
        const priceValue = cycle.pricing_scheme?.fixed_price?.value
        const priceCurrency = cycle.pricing_scheme?.fixed_price?.currency_code
        if (intervalCount !== 1) continue
        if (priceCurrency !== currency) continue
        const interval: 'monthly' | 'yearly' | null =
          intervalUnit === 'MONTH'
            ? 'monthly'
            : intervalUnit === 'YEAR'
              ? 'yearly'
              : null
        if (!interval || !priceValue) continue
        const amount = parseFloat(priceValue)
        if (!Number.isFinite(amount)) continue
        parsed = { interval, amount }
      }

      discovered.push({
        id: plan.id,
        interval: parsed.interval,
        amount: parsed.amount,
        status: plan.status,
      })
    }

    if (plans.length < 20) break
    if (listResp.total_pages && page >= listResp.total_pages) break
  }

  // Group by (interval, amount, currency). For each group:
  //  - canonical = plan currently in catalog (stable references for
  //    existing subscribers), else the first discovered.
  //  - everyone else in the group is a duplicate → deactivate.
  //  - update catalog to point to canonical.
  const groups = new Map<string, Discovered[]>()
  for (const p of discovered) {
    const k = catalogKey(p.interval, p.amount, currency)
    const arr = groups.get(k) ?? []
    arr.push(p)
    groups.set(k, arr)
  }
  for (const [k, members] of groups) {
    const inCatalog = catalog[k]?.planId
    const canonical =
      (inCatalog && members.some((m) => m.id === inCatalog))
        ? inCatalog
        : members[0].id
    // Always (re-)set catalog so the field reflects the canonical
    // choice for this key, even if it was already there.
    const first = members[0]
    catalog[k] = {
      planId: canonical,
      amount: first.amount,
      interval: first.interval,
      currency,
    }
    if (members.length > 1) {
      console.warn(
        `[paypal/backfill] ${members.length} duplicate plans for ${k} — keeping ${canonical}, deactivating ${members.length - 1}`,
      )
    }
    for (const m of members) {
      if (m.id === canonical) continue
      // Best-effort — already-INACTIVE returns an error PayPal-side
      // but deactivatePaypalPlan swallows it.
      await deactivatePaypalPlan(m.id)
    }
  }
}

async function syncPlansForPricing(
  pricing: {
    monthly: { regular: number; sale: number | null }
    yearly: { regular: number; sale: number | null }
    currency: string
  },
  opts: {
    /**
     * Force a full PayPal list+dedupe pass even when no slot
     * appears to need a new plan. Set true from the admin "save
     * prices" flow so each save also opportunistically cleans up
     * any historical duplicates. Leave false from the buy flow so
     * a customer click doesn't pay for a ~5s list crawl when
     * prices are unchanged.
     */
    forceBackfill?: boolean
  } = {},
): Promise<PlanSetForPricing> {
  const db = getDb()
  const ref = db.collection('appConfig').doc('pricing')
  const snap = await ref.get()
  const existing = snap.exists
    ? (snap.data() as unknown as Record<string, unknown>)
    : {}
  const existingPlans = (existing.paypalPlans ?? {}) as {
    monthlyRegular?: { planId: string; amount: number }
    monthlySale?: { planId: string; amount: number } | null
    yearlyRegular?: { planId: string; amount: number }
    yearlySale?: { planId: string; amount: number } | null
  }

  // Mutable working copy of the catalog. Backfilled below from the
  // current slot state so legacy data (deployed before the catalog
  // existed) gets indexed on its next sync.
  const catalog: Record<string, CatalogEntry> =
    ((existing.paypalPlansCatalog as Record<string, CatalogEntry> | undefined) ?? {})

  function backfillCatalogFromSlot(
    slot: { planId: string; amount: number } | null | undefined,
    interval: 'monthly' | 'yearly',
  ) {
    if (!slot) return
    const k = catalogKey(interval, slot.amount, pricing.currency)
    if (!catalog[k]) {
      catalog[k] = {
        planId: slot.planId,
        amount: slot.amount,
        interval,
        currency: pricing.currency,
      }
    }
  }
  backfillCatalogFromSlot(existingPlans.monthlyRegular, 'monthly')
  backfillCatalogFromSlot(existingPlans.monthlySale, 'monthly')
  backfillCatalogFromSlot(existingPlans.yearlyRegular, 'yearly')
  backfillCatalogFromSlot(existingPlans.yearlySale, 'yearly')

  const productId = await getOrCreateProduct()

  // Decide whether we need to ask PayPal about its actual plan
  // inventory. We only crawl when at least one slot is going to
  // create or change its plan AND the target (interval, amount,
  // currency) isn't already in our catalog. For an admin save that
  // doesn't actually change anything, we stay in fast paths and
  // never hit PayPal's list endpoint.
  type SlotSpec = readonly [
    'monthlyRegular' | 'monthlySale' | 'yearlyRegular' | 'yearlySale',
    number | null,
    'monthly' | 'yearly',
  ]
  const slotSpecs: readonly SlotSpec[] = [
    ['monthlyRegular', pricing.monthly.regular, 'monthly'],
    ['monthlySale', pricing.monthly.sale, 'monthly'],
    ['yearlyRegular', pricing.yearly.regular, 'yearly'],
    ['yearlySale', pricing.yearly.sale, 'yearly'],
  ]
  const needsPayPalBackfill =
    opts.forceBackfill ||
    slotSpecs.some(([slot, amount, interval]) => {
      if (amount == null) return false
      const persisted = existingPlans[slot]
      if (persisted && persisted.amount === amount) return false  // fast path
      const k = catalogKey(interval, amount, pricing.currency)
      return !catalog[k]
    })
  if (needsPayPalBackfill) {
    await backfillCatalogFromPayPal(catalog, productId, pricing.currency)
    // After backfill + dedupe, a slot may still point to a planId
    // we just deactivated (because it was a duplicate). Redirect
    // each slot to the canonical plan for its (interval, amount,
    // currency) so reuseOrCreate's fast path uses the live plan.
    function redirectSlotToCanonical(
      slot: 'monthlyRegular' | 'monthlySale' | 'yearlyRegular' | 'yearlySale',
      interval: 'monthly' | 'yearly',
    ) {
      const persisted = existingPlans[slot]
      if (!persisted) return
      const k = catalogKey(interval, persisted.amount, pricing.currency)
      const canonical = catalog[k]?.planId
      if (canonical && canonical !== persisted.planId) {
        existingPlans[slot] = { planId: canonical, amount: persisted.amount }
      }
    }
    redirectSlotToCanonical('monthlyRegular', 'monthly')
    redirectSlotToCanonical('monthlySale', 'monthly')
    redirectSlotToCanonical('yearlyRegular', 'yearly')
    redirectSlotToCanonical('yearlySale', 'yearly')
  }

  async function reuseOrCreate(
    slot: 'monthlyRegular' | 'monthlySale' | 'yearlyRegular' | 'yearlySale',
    amount: number | null,
    interval: 'monthly' | 'yearly',
    label: string,
  ): Promise<{ planId: string; amount: number } | null> {
    const persisted = existingPlans[slot]

    // Slot now empty (e.g. sale removed). Deactivate the old plan
    // for tidiness, but KEEP its catalog entry — we may want to
    // resurrect it if the price comes back.
    if (amount === null) {
      if (persisted) await deactivatePaypalPlan(persisted.planId)
      return null
    }

    // Fast path: slot already at this price → nothing to do.
    if (persisted && persisted.amount === amount) return persisted

    // The slot's plan needs to change. Check the catalog first —
    // if we've ever minted a plan at this exact (interval, amount,
    // currency) combo, reuse it.
    const k = catalogKey(interval, amount, pricing.currency)
    const catalogHit = catalog[k]
    if (catalogHit) {
      try {
        // Re-activate in case the plan was deactivated in a prior
        // swap. activatePaypalPlan handles the "already active" 422
        // as success.
        await activatePaypalPlan(catalogHit.planId)
        // Deactivate the slot's previous plan (different plan_id)
        // so PayPal's plan list isn't littered with stale ACTIVE
        // entries that nobody is subscribing to.
        if (persisted && persisted.planId !== catalogHit.planId) {
          await deactivatePaypalPlan(persisted.planId)
        }
        return { planId: catalogHit.planId, amount }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // Only treat "plan no longer exists" (404 / RESOURCE_NOT_FOUND)
        // as catalog-stale. Transient errors (auth, rate-limit,
        // network) propagate so we don't silently mint duplicates
        // on a flake.
        const stale =
          msg.includes('404') || msg.includes('RESOURCE_NOT_FOUND')
        if (!stale) throw err
        console.warn(
          `[paypal] catalog entry ${k} (${catalogHit.planId}) no longer exists on PayPal, recreating:`,
          msg,
        )
        delete catalog[k]
        // Fall through to create branch below.
      }
    }

    // Catalog miss (or stale hit) — deactivate the slot's old plan,
    // create a new one, and add it to the catalog for next time.
    if (persisted) await deactivatePaypalPlan(persisted.planId)
    const newId = await createPaypalPlan({
      productId,
      name: `${PAYPAL_PRODUCT_NAME} — ${label}`,
      amount,
      currency: pricing.currency,
      interval,
    })
    catalog[k] = {
      planId: newId,
      amount,
      interval,
      currency: pricing.currency,
    }
    return { planId: newId, amount }
  }

  const monthlyRegular = await reuseOrCreate(
    'monthlyRegular',
    pricing.monthly.regular,
    'monthly',
    `Monthly Regular (${pricing.monthly.regular} ${pricing.currency})`,
  )
  const monthlySale = await reuseOrCreate(
    'monthlySale',
    pricing.monthly.sale,
    'monthly',
    `Monthly Sale (${pricing.monthly.sale} ${pricing.currency})`,
  )
  const yearlyRegular = await reuseOrCreate(
    'yearlyRegular',
    pricing.yearly.regular,
    'yearly',
    `Yearly Regular (${pricing.yearly.regular} ${pricing.currency})`,
  )
  const yearlySale = await reuseOrCreate(
    'yearlySale',
    pricing.yearly.sale,
    'yearly',
    `Yearly Sale (${pricing.yearly.sale} ${pricing.currency})`,
  )
  if (!monthlyRegular || !yearlyRegular) {
    throw new Error('Pricing missing regular monthly/yearly')
  }
  await ref.set(
    {
      paypalPlans: {
        monthlyRegular,
        monthlySale,
        yearlyRegular,
        yearlySale,
      },
      paypalPlansCatalog: catalog,
    },
    { merge: true },
  )
  return {
    monthlyRegularPlanId: monthlyRegular.planId,
    monthlySalePlanId: monthlySale?.planId ?? null,
    yearlyRegularPlanId: yearlyRegular.planId,
    yearlySalePlanId: yearlySale?.planId ?? null,
  }
}

/**
 * Unified PayPal endpoint. ONE serverless function handles every
 * PayPal-related operation in the system, dispatched on
 * `?action=...` query parameter:
 *
 *   - webhook              PayPal callbacks (subscription events)
 *   - create-subscription  User clicks "subscribe" on /buy
 *   - session              User logs in on /manage
 *   - status               /manage refreshes subscription list
 *   - cancel               User cancels subscription
 *   - sync-plans           Admin saves new pricing → sync PayPal Plans
 *
 * Why one big file: the Vercel Hobby plan caps a deployment at 12
 * serverless functions. The original split (one file per action)
 * pushed the project over the limit. Consolidating into a single
 * dispatcher is the standard workaround on Vercel — same pattern
 * Stripe, GitHub Apps, etc. use when bundling related actions.
 *
 * Per-action auth model:
 *   - webhook              PayPal signature header (cryptographic)
 *   - create-subscription  Public (anyone with email can subscribe)
 *   - session              Email+password via Firebase Identity Toolkit
 *   - status               Session JWT (1-hour, scoped to subscription ids)
 *   - cancel               Session JWT + Firestore ownership check
 *   - sync-plans           Firebase ID token + admin email allowlist
 *
 * No action is shared with another — each has its own gate. Mixing
 * them in one file doesn't weaken security, just routing.
 */

export const config = {
  // Webhook + sync-plans can be slow (multiple PayPal API
  // round-trips). 60s is the Hobby plan max and matches what the
  // previous split files used.
  maxDuration: 60,
}

const ADMIN_EMAILS = ['dyshalts@gmail.com']
// Bumped from 1h to 24h after the /revisions workspace launched —
// editors spend MUCH longer in a workspace than they do on /account
// (which is a quick "check status, manage subscription, leave"
// flow). A 1h session meant a user uploading a long video round
// could hit a hard logout mid-task with no warning. 24h matches
// the desktop's Firebase ID-token refresh cadence so /account
// users see a similar lifetime regardless of which surface they
// signed in on.
const SESSION_TTL_SECONDS = 24 * 60 * 60
const MAX_REASON_LENGTH = 500
// The site's public address: email links, PayPal return fallback, support
// links. dmplus.net still serves the API (installed apps, webhooks) and
// redirects its pages here.
const WEBSITE_BASE = 'https://www.framelineapp.com'

/** Where PayPal sends the buyer back to: the site origin they bought from,
 *  since their signed-in session lives in that origin's storage. Both the
 *  old and the new domain serve the site; anything else (the desktop app,
 *  a missing header) gets WEBSITE_BASE. */
const BUYER_ORIGINS = new Set([
  'https://dmplus.net',
  'https://www.dmplus.net',
  'https://framelineapp.com',
  'https://www.framelineapp.com',
])
function buyerOrigin(req: VercelRequest): string {
  const origin = req.headers.origin
  return typeof origin === 'string' && BUYER_ORIGINS.has(origin) ? origin : WEBSITE_BASE
}

/**
 *  Email-provider whitelist for signup.
 *
 *  Mirror of src/lib/emailDomains.ts in the desktop repo — they
 *  must stay in sync. The client enforces this for immediate UX
 *  feedback; we enforce it again here because a hostile client
 *  could bypass the JS check and call the API directly.
 *
 *  Why a whitelist: throwaway-mail providers spin up new domains
 *  constantly; a blocklist would need constant maintenance. The
 *  finite set of major consumer providers below covers ~95% of
 *  real users and is stable for years.
 */
const ALLOWED_EMAIL_DOMAINS = new Set<string>([
  // 1. Google
  'gmail.com', 'googlemail.com',
  // 2. Microsoft (Outlook / Hotmail / Live / MSN)
  'outlook.com', 'outlook.co.il', 'hotmail.com', 'hotmail.co.il',
  'live.com', 'live.co.il', 'msn.com',
  // 3. Yahoo
  'yahoo.com', 'yahoo.co.il', 'ymail.com', 'rocketmail.com',
  // 4. Apple iCloud
  'icloud.com', 'me.com', 'mac.com',
  // 5. Proton
  'proton.me', 'protonmail.com', 'pm.me',
  // 6. AOL
  'aol.com',
  // 7. GMX
  'gmx.com', 'gmx.net', 'gmx.de',
  // 8. Yandex
  'yandex.com', 'yandex.ru', 'ya.ru',
  // + Walla (Israeli — primary audience)
  'walla.co.il', 'walla.com',
])

function isAllowedEmailDomain(rawEmail: string): boolean {
  const at = rawEmail.lastIndexOf('@')
  if (at < 0 || at === rawEmail.length - 1) return false
  const domain = rawEmail.slice(at + 1).trim().toLowerCase()
  return ALLOWED_EMAIL_DOMAINS.has(domain)
}

const EMAIL_DOMAIN_REJECTION_MESSAGE =
  'ניתן להירשם רק עם כתובת מייל מספק מוכר (Gmail, Outlook, Yahoo, iCloud וכו׳)'

/** Feature flag — if set to "true" the SSO/session/trial/redeem
 *  endpoints enforce that the Firebase ID token's email_verified
 *  claim is true. Default OFF so the deploy doesn't lock out
 *  existing users (whose accounts were created before we required
 *  verification). Flow:
 *    1. Deploy with the flag off.
 *    2. Operator calls action=admin-migrate-email-verified once
 *       to flip emailVerified=true on every existing user.
 *    3. Operator sets ENFORCE_EMAIL_VERIFIED="true" in Vercel.
 *    4. Enforcement begins on next request.
 *  Without the flag, users with email_verified=false would lose
 *  access between (1) and (2) — including the operator who needs
 *  to perform the migration. */
function emailVerificationEnforced(): boolean {
  return process.env.ENFORCE_EMAIL_VERIFIED === 'true'
}

/**
 * Sliding-window rate limit backed by Firestore. Returns true if
 * the action is allowed, false if the caller has exceeded `max`
 * actions in the last `windowSecs` seconds.
 *
 * Why Firestore and not Upstash/Redis: Upstash is already in
 * package.json but never configured (no env vars, no working
 * client). Adding a second infra dependency just for rate-limiting
 * would require the operator to provision Upstash. Firestore is
 * already running, can do this for free, and the per-action cost
 * (one get + one set) is well under the daily quota for any
 * realistic load on a SaaS this size.
 *
 * The window is "naive sliding" — we store windowStart + count and
 * reset both when the window expires. A more sophisticated leaky
 * bucket would be marginally more accurate near the edge but
 * isn't worth the extra complexity for this kind of soft DOS
 * protection.
 */
async function tryRateLimit(
  key: string,
  max: number,
  windowSecs: number,
): Promise<boolean> {
  const db = getDb()
  const ref = db.collection('rateLimits').doc(key)
  const now = Date.now()
  const windowMs = windowSecs * 1000
  return await db.runTransaction(async (txn) => {
    const snap = await txn.get(ref)
    const data = snap.exists
      ? (snap.data() as { windowStart?: number; count?: number })
      : {}
    const windowStart = typeof data.windowStart === 'number' ? data.windowStart : 0
    const count = typeof data.count === 'number' ? data.count : 0
    if (now - windowStart > windowMs) {
      // New window — reset.
      txn.set(ref, { windowStart: now, count: 1 })
      return true
    }
    if (count >= max) {
      return false
    }
    txn.set(ref, { windowStart, count: count + 1 })
    return true
  })
}

interface IdentityResponse {
  localId?: string
  email?: string
  users?: Array<{ email?: string; localId?: string }>
  error?: { code?: number; message?: string }
}

interface SessionClaims {
  uid: string
  email: string
  subscriptionIds: string[]
  iat: number
  exp: number
}

interface KeyDoc {
  key?: string
  redeemedBy?: string
  buyerEmail?: string
  redeemedByEmail?: string
  expiresAt?: string
  subscriptionId?: string
  subscriptionStatus?: string
  subscriptionStartedAt?: string
  subscriptionCancelledAt?: string
  subscriptionPrice?: number
  subscriptionCurrency?: string
  subscriptionPlanDays?: number
  planDays?: number
  // Subscription tier this key grants (Free/Basic/Pro/Ultra). Stamped at
  // mint/renew/tier-change; legacy keys without it are treated as Pro.
  tier?: string
  // Stamped by handlePaymentFailed when PayPal's PAYMENT.FAILED
  // webhook fires; lets the admin panel surface at-risk
  // subscriptions and lets us debug retry behaviour after the fact.
  paymentFailedAt?: string
  paymentFailureCount?: number
}

/* ─────────────────────────────────────────────────────────────
 *  Kill switch (maintenance mode)
 *
 *  A master switch stored in appConfig/global.killSwitch. When ON,
 *  the user-facing data actions below return 503 ("under maintenance")
 *  while EVERY admin / auth / passkey / webhook action stays alive so
 *  the operator can always turn it back off and PayPal events are not
 *  lost.
 *
 *  Cost discipline: the flag is cached in-memory per serverless
 *  instance for KILL_TTL_MS, so checking it costs at most ~1 Firestore
 *  read per instance per 30s — NOT one read per request. It also fails
 *  OPEN: any read error is treated as "not killed" so a transient
 *  Firestore hiccup can never brick the live site.
 * ───────────────────────────────────────────────────────────── */
let killCache: { value: boolean; ts: number } | null = null
const KILL_TTL_MS = 30_000
/** Public actions blocked while maintenance mode is ON. Admin, auth,
 *  passkey, gate, webhook and the static get-* config reads are NOT
 *  here — they must keep working so the operator can recover and the
 *  marketing pages still render. */
const KILL_BLOCKED_ACTIONS = new Set<string>([
  'create-subscription',
  'session',
  'restore-session',
  'sso',
  'status',
  'cancel',
  'cancel-preview',
  'billing-history',
  'signup-request-code',
  'signup-verify-code',
  'verify-existing-request-code',
  'verify-existing-confirm-code',
  'mint-renew-token',
  'update-marketing-opt-in',
  'partner-login',
  'partner-stats',
])
async function isSiteKilled(): Promise<boolean> {
  const now = Date.now()
  if (killCache && now - killCache.ts < KILL_TTL_MS) return killCache.value
  try {
    const snap = await getDb().collection('appConfig').doc('global').get()
    const v =
      snap.exists && (snap.data() as { killSwitch?: boolean }).killSwitch === true
    killCache = { value: v, ts: now }
    return v
  } catch {
    return false // fail open — never brick the site on a read error
  }
}
/** Let a config write update the cache immediately (so the operator
 *  sees the switch take effect without waiting out the TTL). */
function primeKillCache(value: boolean): void {
  killCache = { value, ts: Date.now() }
}

/* ── Telegram alerts (operational push to the owner) ───────────────
 *  Uses a DEDICATED alert bot + chat, separate from the feedback bot,
 *  so operational alerts (failed webhook, failed customer payment,
 *  dispute, kill-switch, server errors) land in their own group.
 *  Configure TELEGRAM_ALERT_BOT_TOKEN + TELEGRAM_ALERT_CHAT_ID; if
 *  either is missing, alerts are simply skipped. Best-effort: any error
 *  is swallowed — an alert can NEVER break the main flow. */
async function sendTelegramAlert(
  text: string,
  opts?: { replyMarkup?: unknown },
): Promise<void> {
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
        ...(opts?.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
      }),
    })
  } catch (e) {
    console.error('[telegram-alert] failed:', e)
  }
}

/** De-dupe burst alerts: at most one alert per key per window, so an
 *  incident that throws repeatedly doesn't flood the chat. */
const recentAlerts = new Map<string, number>()
function alertNotThrottled(key: string, windowMs = 60_000): boolean {
  const now = Date.now()
  const last = recentAlerts.get(key) || 0
  if (now - last < windowMs) return false
  recentAlerts.set(key, now)
  return true
}

/* ─────────────────────────────────────────────────────────────
 *  Backups — full logical snapshot of Firestore → Cloudflare R2
 *
 *  One JSON object per backup under the `backups/` prefix in the same
 *  R2 bucket used for revision media (free up to 10GB). Every document
 *  is captured by its FULL PATH (via collectionGroup) so nested
 *  subcollections (e.g. notes) are included and a restore is exact.
 *  Firestore Timestamps are tagged so they survive the JSON round-trip.
 *
 *  Cost: R2 storage is tiny (KBs–MBs); the only Firestore cost is the
 *  reads to build a backup (~1 read/doc), well within the free daily
 *  allowance at this scale. Same R2 creds as api/revisions.ts.
 * ───────────────────────────────────────────────────────────── */
const BACKUP_BUCKET = process.env.R2_BUCKET || ''
const BACKUP_PREFIX = 'backups/'
/** Collections captured in a backup. collectionGroup() matches each by
 *  name at ANY depth, so this covers both top-level collections and
 *  nested subcollections like `notes`. Transient/regenerable data
 *  (rate limits, login codes, webhook-dedupe log, etc.) is excluded. */
const BACKUP_COLLECTIONS = [
  'productKeys',
  'users',
  'appConfig',
  // חבילות-המונחים לתמלול. נערכות ידנית באדמין ואינן נגזרות משום
  // מקור אחר — בלי זה עבודת-האוצרות תלך לאיבוד בשחזור.
  'glossaryPacks',
  // Admin-only persistent config (sibling of appConfig): logs password,
  // Pro/trial storage quotas, and the עוסק identity + signature for the
  // 8356 PDF. Set manually by the admin and not derivable from anything
  // else, so it MUST be in the backup — appConfig alone isn't enough.
  'adminConfig',
  'referralPartners',
  'receipts',
  // Permanent, key-independent tax ledger behind the עסקת אקראי
  // report — must survive even if a key is deleted, so it has to be in
  // the backup alongside receipts (both are tax records).
  'casualLedger',
  'trialFingerprints',
  'usageStats',
  // Aggregate counters (email sends, etc.) — durable, cheap to store.
  'metrics',
  'feedback',
  'integrations',
  'pendingSubscriptions',
  // PayMe's side of each subscription bought through it, and its refunds.
  'paymeSubs',
  'paymeRefunds',
  'adminCredentials',
  'adminSecurity',
  // Blocked accounts' computers and mailboxes; lost, a new account would get in.
  'bans',
  'revisionProjects',
  'revisionGroups',
  'notes',
  // Client deliveries ("מסירה ללקוח") — the metadata + share tokens +
  // password hashes for every active delivery. The R2 video bytes live
  // outside Firestore (and are TTL-deleted), but this list/metadata is
  // user data and belongs in the backup.
  'deliveries',
  // App-update catalog (latest + draft release: version, download URLs,
  // release notes, exempt versions). Admin-managed config; losing it
  // would break auto-update until re-entered.
  'appReleases',
  // Saved newsletter drafts (subject + heading + HTML body). Hand-written
  // admin content, not derivable from anything else.
  'newsletterPresets',
  // NOTE: audio-sync telemetry is NOT here — it lives in Cloudflare R2 under
  // `sync-telemetry/` (fingerprints are heavy), not Firestore, so the Firestore
  // backup doesn't touch it. See handleAdminSyncTelemetryExport.
]
let _backupR2: S3Client | null = null
function getBackupR2(): S3Client {
  if (_backupR2) return _backupR2
  const accountId = process.env.R2_ACCOUNT_ID
  const accessKeyId = process.env.R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
  if (!accountId || !accessKeyId || !secretAccessKey || !BACKUP_BUCKET) {
    throw new Error(
      'R2 env vars missing (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET)',
    )
  }
  _backupR2 = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  })
  return _backupR2
}

/** Firestore Timestamp → tagged JSON (and back) so date fields survive
 *  a JSON round-trip. Everything else is plain JSON (their docs mostly
 *  use ISO strings already). */
function serializeForBackup(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  const t = v as { toDate?: () => Date; seconds?: number }
  if (typeof t.toDate === 'function' && typeof t.seconds === 'number') {
    return { __t: 'ts', v: t.toDate().toISOString() }
  }
  if (Array.isArray(v)) return v.map(serializeForBackup)
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = serializeForBackup(val)
  }
  return out
}
function reviveFromBackup(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(reviveFromBackup)
  const rec = v as Record<string, unknown>
  if (rec.__t === 'ts' && typeof rec.v === 'string') {
    return Timestamp.fromDate(new Date(rec.v))
  }
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(rec)) out[k] = reviveFromBackup(val)
  return out
}

interface BackupPayload {
  version: number
  createdAt: string
  type: string
  collections: string[]
  docCount: number
  docs: Array<{ path: string; data: unknown }>
}

/** Read every backed-up collection (including nested) into a payload. */
async function buildBackupPayload(type: string): Promise<BackupPayload> {
  const db = getDb()
  const docs: Array<{ path: string; data: unknown }> = []
  for (const name of BACKUP_COLLECTIONS) {
    const snap = await db.collectionGroup(name).get()
    for (const d of snap.docs) {
      docs.push({ path: d.ref.path, data: serializeForBackup(d.data()) })
    }
  }
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    type,
    collections: BACKUP_COLLECTIONS,
    docCount: docs.length,
    docs,
  }
}

/** Build a backup and upload it to R2. Returns its key + size. */
async function createBackup(
  type: 'manual' | 'auto' | 'prerestore',
): Promise<{ key: string; sizeBytes: number; docCount: number; createdAt: string }> {
  const payload = await buildBackupPayload(type)
  const body = JSON.stringify(payload)
  const sizeBytes = Buffer.byteLength(body, 'utf8')
  const stamp = payload.createdAt.replace(/[:.]/g, '-')
  const key = `${BACKUP_PREFIX}${type}-${stamp}.json`
  await getBackupR2().send(
    new PutObjectCommand({
      Bucket: BACKUP_BUCKET,
      Key: key,
      Body: body,
      ContentType: 'application/json',
    }),
  )
  return { key, sizeBytes, docCount: payload.docCount, createdAt: payload.createdAt }
}

/** Turn a cadence-in-minutes into a cron expression for the Cloudflare
 *  backup worker, so it fires ONLY at the needed times (one request
 *  each) instead of knocking every minute. Sub-hour / hour / day cases
 *  map cleanly; awkward cases (e.g. every 90 min, or multi-day, whose
 *  day-of-month stepping resets monthly) fall back to a more frequent
 *  base — the server-side due-check then guarantees a snapshot is only
 *  actually written when the real interval has elapsed. */
function minutesToCron(m: number): string {
  if (!Number.isFinite(m) || m < 1) return '0 3 * * *' // daily 03:00
  m = Math.round(m)
  if (m < 60) return `*/${Math.max(1, m)} * * * *`
  if (m === 60) return '0 * * * *'
  if (m % 60 === 0) {
    const h = m / 60
    if (h < 24 && 24 % h === 0) return `0 */${h} * * *`
  }
  if (m % 1440 === 0) {
    const d = m / 1440
    if (d === 1) return '0 3 * * *'
    if (d <= 28) return `0 3 */${d} * *` // approximate; due-check is the guard
    return '0 3 1 * *' // ~monthly
  }
  // Awkward interval → knock hourly; due-check enforces the real cadence.
  return '0 * * * *'
}

/** Push the computed schedule to the Cloudflare backup worker via the
 *  CF API, so the panel is the single source of truth for cadence.
 *  Optional + best-effort: if the CF env vars aren't set we just skip
 *  (the worker keeps whatever cron it was deployed with). Requires
 *  CF_ACCOUNT_ID + CF_API_TOKEN (token scope: "Workers Scripts:Edit");
 *  worker name defaults to dmplus-backup-cron. */
async function syncBackupCron(
  intervalMinutes: number,
): Promise<{ synced: boolean; cron: string; error?: string }> {
  const cron = minutesToCron(intervalMinutes)
  const accountId = process.env.CF_ACCOUNT_ID
  const token = process.env.CF_API_TOKEN
  const script = process.env.CF_BACKUP_WORKER_NAME || 'dmplus-backup-cron'
  if (!accountId || !token) return { synced: false, cron, error: 'cf-not-configured' }
  try {
    const r = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${script}/schedules`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify([{ cron }]),
      },
    )
    if (!r.ok) {
      const t = await r.text().catch(() => '')
      return { synced: false, cron, error: `cf-${r.status}: ${t.slice(0, 180)}` }
    }
    return { synced: true, cron }
  } catch (e) {
    return { synced: false, cron, error: (e as Error)?.message || 'cf-failed' }
  }
}

/* ── Outgoing-email counter ────────────────────────────────────────
 *  Gmail SMTP caps a free account at ~500 emails/day. We count every
 *  send into metrics/emailSends (UTC hourly buckets) so the dashboard
 *  can show "sent in the last 24h" vs that cap. Email volume is low
 *  (≤500/day by definition), so one increment per send is negligible.
 *  Fire-and-forget — counting must never affect the email itself. */
function recordEmailSent(): void {
  try {
    const bucket = new Date().toISOString().slice(0, 13) // YYYY-MM-DDTHH
    void getDb()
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
/** nodemailer transporter that counts every sendMail. A Proxy keeps all
 *  other methods + the original types intact, so call sites are
 *  unchanged. Replaces direct nodemailer.createTransport() calls. */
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

/* ── Page-view counter (self-metered) ──────────────────────────────
 *  Counts visits to the marketing / buy / account pages. Accumulated
 *  IN MEMORY and flushed to metrics/pageViews (per-day, per-page) in
 *  batches, so even heavy landing-page traffic costs only a few writes
 *  per day. The client de-dupes once per page per browser session, and
 *  a slight under-count on cold starts is fine (it's a rough gauge). */
const pvPending: Record<string, number> = {} // "YYYY-MM-DD|page" -> count
let pvLastFlushTs = Date.now()
const PV_FLUSH_THRESHOLD = 50
const PV_FLUSH_WINDOW_MS = 30 * 60 * 1000
function pvTotalPending(): number {
  let s = 0
  for (const k in pvPending) s += pvPending[k]
  return s
}
function recordPageView(page: string): void {
  try {
    const day = new Date().toISOString().slice(0, 10) // YYYY-MM-DD (UTC)
    const key = `${day}|${page}`
    pvPending[key] = (pvPending[key] || 0) + 1
    const now = Date.now()
    if (
      pvTotalPending() < PV_FLUSH_THRESHOLD &&
      now - pvLastFlushTs < PV_FLUSH_WINDOW_MS
    )
      return
    void flushPageViews()
  } catch {
    /* counting must never throw */
  }
}
async function flushPageViews(): Promise<void> {
  const snapshot = { ...pvPending }
  for (const k in pvPending) delete pvPending[k]
  pvLastFlushTs = Date.now()
  if (Object.keys(snapshot).length === 0) return
  try {
    const days: Record<string, Record<string, FirebaseFirestore.FieldValue>> = {}
    for (const [k, n] of Object.entries(snapshot)) {
      const [day, page] = k.split('|')
      days[day] = days[day] || {}
      days[day][page] = FieldValue.increment(n)
    }
    await getDb()
      .collection('metrics')
      .doc('pageViews')
      .set(
        { days, updatedAt: new Date().toISOString() } as Record<string, unknown>,
        { merge: true },
      )
  } catch {
    // Restore the counts so the next flush retries them.
    for (const [k, n] of Object.entries(snapshot)) {
      pvPending[k] = (pvPending[k] || 0) + n
    }
  }
}

/** Public: record a page view (home / buy / account). No auth — the
 *  client de-dupes per session; the server only accepts the 3 pages. */
function handleTrackPageview(req: VercelRequest, res: VercelResponse) {
  const page = String((req.body as { page?: string })?.page || '')
  if (page === 'home' || page === 'buy' || page === 'account') {
    recordPageView(page)
  }
  return res.status(200).json({ ok: true })
}
/** Admin: return the per-day, per-page visit counts. */
async function handleAdminPageViews(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  await flushPageViews().catch(() => {}) // include the in-memory tail
  const snap = await getDb().collection('metrics').doc('pageViews').get()
  const days =
    (snap.exists
      ? (snap.data() as { days?: Record<string, Record<string, number>> }).days
      : {}) || {}
  return res.status(200).json({ ok: true, days })
}

/* ── Vercel invocation counter (self-metered) ──────────────────────
 *  Vercel's Hobby plan exposes no usage API, so we count function
 *  invocations ourselves: every call to this endpoint is exactly one
 *  invocation. To keep this practically free we accumulate IN MEMORY
 *  and flush to Firestore (metrics/vercelUsage, keyed by month) only
 *  once a batch fills OR the window elapses — a few writes/day, never
 *  one per request, and reads only happen when the dashboard opens.
 *  Best-effort: never blocks or fails a request; a failed flush is
 *  restored so the next request retries. Slightly under-counts (the
 *  unflushed in-memory tail), which is fine for a rough gauge.
 *  See the twin copy in api/revisions.ts. */
// In-memory batching is useless on Vercel: at low traffic each request runs in
// a FRESH instance (cold start), so an accumulated in-memory tail never
// survives to flush — the counter stayed ~0. Instead SAMPLE: each request
// writes with probability VC_SAMPLE, incrementing by 1/VC_SAMPLE, so the
// EXPECTED total equals the real invocation count regardless of instance
// churn — at ~VC_SAMPLE of the write cost, and never hotspotting the doc at
// the full request rate. Best-effort; a skipped/failed write just rounds off.
const VC_SAMPLE = 0.2
const VC_INC = Math.round(1 / VC_SAMPLE)
function recordVercelInvocation(): void {
  if (Math.random() >= VC_SAMPLE) return
  const month = new Date().toISOString().slice(0, 7)
  getDb()
    .collection('metrics')
    .doc('vercelUsage')
    .set(
      { counts: { [month]: FieldValue.increment(VC_INC) }, updatedAt: Date.now() },
      { merge: true },
    )
    .catch(() => {})
}

// >>> PREFRAME
/* ─────────────────────────────────────────────────────────────
 *  Preframe — the pre-production app of the Frameline family
 *  (repo ~/Documents/preproduction-suite; docs/accounts.md there).
 *
 *  Its accounts, plans, monthly AI-picture allowance, companies,
 *  projects, people and invitations live in ITS OWN Firebase project
 *  (`preframe-1c256`, key in env PREFRAME_FIREBASE_SERVICE_ACCOUNT).
 *  People sign in with their Frameline account; the ID token is
 *  checked here as everywhere else in this file. Only this server
 *  reaches that database (its rules deny every client). Preframe's
 *  two Cloudflare Workers (real-time sync, AI pictures) hold no key:
 *  they ask here with the person's own ID token.
 *
 *  One action, `preframe`, with `op` in the body (pfHandle). Everything
 *  between the PREFRAME markers is cut out by tests/load-preframe.ts
 *  and run against a database in memory, so it stays self-contained:
 *  it uses `crypto` and the firebase-admin names imported at the top
 *  of this file, and nothing else from it.
 * ───────────────────────────────────────────────────────────── */

const PF_PROJECT_ID = 'preframe-1c256'

// ---- the database: the small part of Firestore this code uses ----
// A document is a path and plain fields; every read carries its
// version (update time), and a write may hold only if the document is
// still that version — how a decision made on a read stays true when
// two requests come at once (pfAtomically reads, decides, tries again).

type PfValue = string | number | boolean | null | PfValue[] | { [key: string]: PfValue }
type PfFields = { [key: string]: PfValue }
interface PfSnapshot {
  path: string
  id: string
  data: PfFields
  version: string
}
type PfFilter = [field: string, op: '==' | 'array-contains' | 'in', value: PfValue]
type PfWrite =
  | { op: 'create'; path: string; data: PfFields }
  | { op: 'set'; path: string; data: PfFields }
  | { op: 'update'; path: string; data: PfFields; ifVersion?: string }
  | { op: 'delete'; path: string; ifVersion?: string }
interface PfStore {
  get(path: string): Promise<PfSnapshot | null>
  getAll(paths: string[]): Promise<(PfSnapshot | null)[]>
  /** Documents of a collection passing every filter (unordered). */
  query(collection: string, filters: PfFilter[], limit?: number): Promise<PfSnapshot[]>
  /** All the writes or none; PfConflict when a condition no longer holds. */
  commit(writes: PfWrite[]): Promise<void>
}

/** Someone else wrote first: read again and decide again. */
class PfConflict extends Error {}

/** A refusal with words for the person (Hebrew) and an HTTP status. */
class PfRefused extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function pfAtomically<T>(fn: () => Promise<T>, tries = 10): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (err) {
      if (!(err instanceof PfConflict) || i >= tries) throw err
      await new Promise((r) => setTimeout(r, Math.random() * 25 * i))
    }
  }
}

async function pfCreateIfMissing(store: PfStore, path: string, data: PfFields): Promise<boolean> {
  try {
    await store.commit([{ op: 'create', path, data }])
    return true
  } catch (err) {
    if (err instanceof PfConflict) return false
    throw err
  }
}

/** A path from plain ids only (nothing a request could use to reach another collection). */
function pfPath(...parts: string[]): string {
  for (const p of parts) if (!/^[A-Za-z0-9_-]{1,128}$/.test(p)) throw new PfRefused(400, 'מזהה לא תקין.')
  return parts.join('/')
}

type PfDocSnap = Awaited<ReturnType<ReturnType<Firestore['doc']>['get']>>
type PfQuery = ReturnType<ReturnType<Firestore['collection']>['where']>

/** Firestore through firebase-admin. The version is the update time, as seconds:nanoseconds. */
function pfAdminStore(db: Firestore): PfStore {
  const snap = (d: PfDocSnap): PfSnapshot | null =>
    d.exists && d.updateTime ? { path: d.ref.path, id: d.id, data: (d.data() ?? {}) as PfFields, version: `${d.updateTime.seconds}:${d.updateTime.nanoseconds}` } : null
  const timeOf = (version: string) => {
    const [s, n] = version.split(':').map(Number)
    return new Timestamp(s, n)
  }
  // ALREADY_EXISTS, FAILED_PRECONDITION, NOT_FOUND, ABORTED: the write lost a race.
  const LOST = new Set([6, 9, 5, 10])
  return {
    async get(path) {
      return snap(await db.doc(path).get())
    },
    async getAll(paths) {
      if (!paths.length) return []
      return (await db.getAll(...paths.map((p) => db.doc(p)))).map(snap)
    },
    async query(collection, filters, limit) {
      let q: PfQuery = db.collection(collection)
      for (const [field, op, value] of filters) q = q.where(field, op, value)
      if (limit) q = q.limit(limit)
      return (await q.get()).docs.map((d) => snap(d)!).filter(Boolean)
    },
    async commit(writes) {
      if (!writes.length) return
      const batch = db.batch()
      for (const w of writes) {
        const ref = db.doc(w.path)
        if (w.op === 'create') batch.create(ref, w.data)
        else if (w.op === 'set') batch.set(ref, w.data)
        else if (w.op === 'update') {
          if (w.ifVersion) batch.update(ref, w.data, { lastUpdateTime: timeOf(w.ifVersion) })
          else batch.update(ref, w.data)
        } else if (w.ifVersion) batch.delete(ref, { lastUpdateTime: timeOf(w.ifVersion) })
        else batch.delete(ref)
      }
      try {
        await batch.commit()
      } catch (err) {
        if (LOST.has(Number((err as { code?: unknown }).code))) throw new PfConflict(String(err))
        throw err
      }
    },
  }
}

// ---- accounts, plans, the monthly allowance ----
//   accounts/{uid}          email (lower-case), emailVerified, name, createdAt, seenAt
//   subscriptions/{uid}     plan, status ('active'|'canceled'|'expired'), source, startedAt,
//                           periodEnd (null = open-ended), providerRef, updatedAt
//   usage/{uid}_{YYYY-MM}   uid, month, pictures (taken), neurons (what they cost us),
//                           pending {reservation id: when} (taken, not yet settled)
//   events/{random}         at, uid, kind, data (grants, for support)

interface PfIdentity {
  uid: string
  email: string
  emailVerified: boolean
  name: string
}

type PfPlan = 'free' | 'sub'
/** AI pictures a month paid by us; 0 = only the free daily allowance everyone shares.
 *  1,500: Daniel's number (2026-10-12). */
const PF_PICTURES_A_MONTH: Record<PfPlan, number> = { free: 0, sub: 1500 }
/** The most one picture may be booked at (a net under a wrong report; a frame is ~170-500). */
const PF_MAX_NEURONS_A_PICTURE = 20_000

const pfIso = (now: number) => new Date(now).toISOString()
const pfMonthOf = (now: number) => new Date(now).toISOString().slice(0, 7)

function pfRandomId(length = 20): string {
  return Array.from(crypto.randomBytes(length), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('')
}

/** How often "last seen" is written: a visit every few seconds need not be a write. */
const PF_SEEN_EVERY = 60 * 60_000
const pfVisits = new WeakMap<PfStore, Map<string, number>>()

/** Records that this account was here (creating it on the first visit). */
async function pfTouchUser(store: PfStore, who: PfIdentity, now: number): Promise<void> {
  let recently = pfVisits.get(store)
  if (!recently) pfVisits.set(store, (recently = new Map()))
  const key = `${who.uid}\n${who.email}\n${who.name}\n${who.emailVerified}`
  const last = recently.get(key)
  if (last !== undefined && now >= last && now - last < PF_SEEN_EVERY) return
  const path = pfPath('accounts', who.uid)
  const email = who.email.trim().toLowerCase()
  const have = await store.get(path)
  if (!have) {
    if (!(await pfCreateIfMissing(store, path, { email, emailVerified: who.emailVerified, name: who.name, createdAt: pfIso(now), seenAt: pfIso(now) }))) return pfTouchUser(store, who, now)
  } else {
    const d = have.data
    const name = who.name || String(d.name ?? '') // a token without a name keeps the one known
    const stale = !(Date.parse(String(d.seenAt ?? '')) > now - PF_SEEN_EVERY)
    if (stale || d.email !== email || d.emailVerified !== who.emailVerified || d.name !== name)
      await store.commit([{ op: 'update', path, data: { email, emailVerified: who.emailVerified, name, seenAt: pfIso(now) } }])
  }
  recently.set(key, now)
  if (recently.size > 5000) recently.clear()
}

interface PfAccount {
  uid: string
  email: string
  name: string
}
const pfAccountOf = (s: PfSnapshot): PfAccount => ({ uid: s.id, email: String(s.data.email ?? ''), name: String(s.data.name ?? '') })

async function pfAccountByEmail(store: PfStore, email: string): Promise<PfAccount | null> {
  const found = await store.query('accounts', [['email', '==', email.trim().toLowerCase()]])
  found.sort((a, b) => String(b.data.seenAt ?? '').localeCompare(String(a.data.seenAt ?? '')))
  return found[0] ? pfAccountOf(found[0]) : null
}

/** The plan right now: a subscription that is active and not past its end. */
async function pfPlanOf(store: PfStore, uid: string, now: number): Promise<PfPlan> {
  const sub = (await store.get(pfPath('subscriptions', uid)))?.data
  if (!sub || sub.status !== 'active' || (sub.plan !== 'free' && sub.plan !== 'sub')) return 'free'
  if (typeof sub.periodEnd === 'string' && Date.parse(sub.periodEnd) <= now) return 'free'
  return sub.plan
}

const pfUsagePath = (uid: string, month: string) => pfPath('usage', `${uid}_${month}`)

async function pfUsageOf(store: PfStore, uid: string, month: string): Promise<{ count: number; neurons: number }> {
  const d = (await store.get(pfUsagePath(uid, month)))?.data
  return { count: Number(d?.pictures ?? 0), neurons: Number(d?.neurons ?? 0) }
}

function pfPending(data: PfFields | undefined, now: number): Record<string, string> {
  const out: Record<string, string> = {}
  const raw = data?.pending
  if (raw && typeof raw === 'object' && !Array.isArray(raw))
    for (const [id, at] of Object.entries(raw)) if (typeof at === 'string' && Date.parse(at) > now - 86_400_000) out[id] = at // a day old: never coming
  return out
}

/** Takes one picture out of the month for the AI Worker, which settles it once the picture
 *  is made or not. The reservation id stays between this server and the Worker, so the person
 *  cannot give back a picture they got; taking one themselves only costs themselves. */
async function pfTakePicture(store: PfStore, uid: string, perMonth: number, now: number): Promise<{ ok: boolean; id?: string; month: string; left: number }> {
  const month = pfMonthOf(now)
  if (perMonth <= 0) return { ok: false, month, left: 0 }
  const path = pfUsagePath(uid, month)
  return pfAtomically(async () => {
    const have = await store.get(path)
    const count = Number(have?.data.pictures ?? 0)
    if (count >= perMonth) return { ok: false, month, left: 0 }
    const id = pfRandomId(24)
    const pending = { ...pfPending(have?.data, now), [id]: pfIso(now) }
    await store.commit([
      have ? { op: 'update', path, data: { pictures: count + 1, pending }, ifVersion: have.version } : { op: 'create', path, data: { uid, month, pictures: 1, neurons: 0, pending } },
    ])
    return { ok: true, id, month, left: perMonth - count - 1 }
  })
}

/** Settles a reservation: a picture never made goes back; what it cost goes in the books. */
async function pfSettlePicture(store: PfStore, uid: string, month: string, id: string, made: boolean, neurons: number, now: number): Promise<void> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new PfRefused(400, 'חודש לא תקין.')
  const path = pfUsagePath(uid, month)
  await pfAtomically(async () => {
    const have = await store.get(path)
    const pending = pfPending(have?.data, now)
    if (!have || !(id in pending)) return // settled already, or never taken
    delete pending[id]
    const count = Number(have.data.pictures ?? 0)
    const cost = Math.min(PF_MAX_NEURONS_A_PICTURE, Math.max(0, Number(neurons) || 0))
    await store.commit([
      { op: 'update', path, data: { pictures: made ? count : Math.max(0, count - 1), neurons: Number(have.data.neurons ?? 0) + cost, pending }, ifVersion: have.version },
    ])
  })
}

/** Puts an account on a plan by hand (support, a gift). False when no such account signed in yet. */
async function pfGrant(store: PfStore, email: string, plan: PfPlan, periodEnd: string | null, by: string, now: number): Promise<boolean> {
  const user = await pfAccountByEmail(store, email)
  if (!user) return false
  const at = pfIso(now)
  const path = pfPath('subscriptions', user.uid)
  const have = await store.get(path)
  const event: PfWrite = { op: 'create', path: pfPath('events', pfRandomId()), data: { at, uid: user.uid, kind: 'grant', data: { plan, periodEnd, by } } }
  if (plan === 'free') await store.commit([...(have ? [{ op: 'update' as const, path, data: { status: 'canceled', updatedAt: at } }] : []), event])
  else {
    const startedAt = have?.data.status === 'active' ? String(have.data.startedAt ?? at) : at
    await store.commit([{ op: 'set', path, data: { uid: user.uid, plan, status: 'active', source: 'admin', startedAt, periodEnd, providerRef: null, updatedAt: at } }, event])
  }
  return true
}

// ---- companies, projects, people, invitations, documents ----
//   companies/{id}   name, createdBy, createdAt, members {uid: 'owner'|'admin'|'member'}, memberUids
//   projects/{id}    companyId, name, type, createdBy, createdAt, updatedAt, archived,
//                    members {uid: {role, addedBy, addedAt, overrides}}, memberUids
//                    (its id is the id of the project's own shared document)
//   invites/{token}  projectId, email, role, overrides, createdBy, createdAt, expiresAt, usedBy, usedAt
//   documents/{id}   projectId, kind, createdBy, createdAt — every shared document is one
//                    project's: the project's own, its scripts, their histories, its sheets
// A project's people are kept on the project: one read says who is in it, and a change to
// them is one write that holds only if nobody changed them in between.
//
// What a person may do is decided per TAB of the app (Daniel, 2026-10-16): edit, view or none.
// A plain role gives every tab alike (a viewer views all); "advanced" keeps, per person, the
// tabs set otherwise (`overrides`). Each tab's data is its own shared document (a "tab room",
// named after its project or script plus a suffix, PF_ROOMS), so the sync server enforces it:
// a tab with none is refused, a viewed one is read-only. Tab rooms are never registered: what
// they are follows from their name.

type PfRole = 'manager' | 'editor' | 'viewer'
type PfCompanyRole = 'owner' | 'admin' | 'member'
type PfProjectType = 'feature' | 'series' | 'short' | 'commercial' | 'documentary'
type PfTab = 'script' | 'cards' | 'dev' | 'board' | 'storyboard' | 'light' | 'days' | 'reports'
type PfLevel = 'edit' | 'view' | 'none'
type PfTabs = Record<PfTab, PfLevel>
type PfOverrides = Partial<Record<PfTab, PfLevel>>
const PF_TABS: readonly PfTab[] = ['script', 'cards', 'dev', 'board', 'storyboard', 'light', 'days', 'reports']
/** Tabs drawn from the script's scenes: without reading the script there is nothing in them. */
const PF_FROM_SCRIPT: readonly PfTab[] = ['cards', 'storyboard', 'light', 'days', 'reports']
/** Registered documents (`documents/{id}`) and tab rooms (named, PF_ROOMS). */
type PfDocKind = 'project' | 'script' | 'history' | 'doc' | 'chat' | Exclude<PfTab, 'script'>
/** Tab rooms: the suffix after the project's id, or the script's, and what each holds. The
 *  project's chat and people are a room of their own too, open to everyone in the project. */
const PF_ROOMS: { suffix: string; kind: PfDocKind; of: 'project' | 'script' }[] = [
  { suffix: 'chat', kind: 'chat', of: 'project' },
  { suffix: 'cd', kind: 'cards', of: 'project' }, // the colours' names
  { suffix: 'cd', kind: 'cards', of: 'script' }, // its scenes' cards
  { suffix: 'dev', kind: 'dev', of: 'project' },
  { suffix: 'brd', kind: 'board', of: 'project' },
  { suffix: 'sb', kind: 'storyboard', of: 'project' }, // its settings
  { suffix: 'sb', kind: 'storyboard', of: 'script' }, // its frames
  { suffix: 'lt', kind: 'light', of: 'script' },
  { suffix: 'days', kind: 'days', of: 'project' },
  { suffix: 'rep', kind: 'reports', of: 'project' },
]

const PF_RANK: Record<PfRole, number> = { viewer: 1, editor: 2, manager: 3 }
const pfAtLeast = (role: PfRole | null | undefined, need: PfRole) => !!role && PF_RANK[role] >= PF_RANK[need]
/** A document or project id as the app makes them. */
const pfIsId = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9]{8,40}$/.test(v)
const pfIsRole = (v: unknown): v is PfRole => v === 'manager' || v === 'editor' || v === 'viewer'
const pfIsProjectType = (v: unknown): v is PfProjectType => v === 'feature' || v === 'series' || v === 'short' || v === 'commercial' || v === 'documentary'
/** What may be registered on a first connection (tab rooms never are). */
const pfIsDocKind = (v: unknown): v is 'project' | 'script' | 'history' | 'doc' => v === 'project' || v === 'script' || v === 'history' || v === 'doc'
const pfIsLevel = (v: unknown): v is PfLevel => v === 'edit' || v === 'view' || v === 'none'

/** The tabs set apart from the role, from a request or the database: known tabs and levels only. */
function pfOverridesOf(raw: unknown): PfOverrides {
  const out: PfOverrides = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const t of PF_TABS) if (pfIsLevel((raw as Record<string, unknown>)[t])) out[t] = (raw as Record<string, PfLevel>)[t]
  return out
}

/** What each tab is for someone with this role and these overrides. A manager has every tab. */
function pfTabsFor(role: PfRole, overrides: PfOverrides = {}): PfTabs {
  const base: PfLevel = role === 'viewer' ? 'view' : 'edit'
  const out = {} as PfTabs
  for (const t of PF_TABS) out[t] = role === 'manager' ? 'edit' : (overrides[t] ?? base)
  if (out.script === 'none') for (const t of PF_FROM_SCRIPT) out[t] = 'none'
  return out
}

/** The tab a kind of document belongs to; the project's own document and its chat belong to none. */
const pfTabOfKind = (kind: PfDocKind): PfTab | null => (kind === 'script' || kind === 'history' ? 'script' : kind === 'doc' ? 'reports' : kind === 'project' || kind === 'chat' ? null : kind)

/** The role the sync server gives a connection to a document of this kind: writable (editor,
 *  or manager), read-only (viewer), or none. Everyone in the project reads its own document and
 *  writes in its chat; the project's document (its scripts, the script settings) is written by
 *  whoever writes the script. */
function pfRoleForKind(role: PfRole, tabs: PfTabs, kind: PfDocKind): PfRole | null {
  if (role === 'manager') return 'manager'
  if (kind === 'chat') return 'editor'
  if (kind === 'project') return tabs.script === 'edit' ? 'editor' : 'viewer'
  const level = tabs[pfTabOfKind(kind)!]
  return level === 'edit' ? 'editor' : level === 'view' ? 'viewer' : null
}

const PF_ALL_KINDS: readonly PfDocKind[] = ['project', 'chat', 'script', 'history', 'doc', 'cards', 'dev', 'board', 'storyboard', 'light', 'days', 'reports']
const pfIsCompanyRole = (v: unknown): v is PfCompanyRole => v === 'owner' || v === 'admin' || v === 'member'
const pfIsToken = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9]{32}$/.test(v)

const PF_INVITE_DAYS = 14
/** How stale "last worked on" may get before a visit writes it again. */
const PF_TOUCH_EVERY = 5 * 60_000

interface PfMember {
  role: PfRole
  addedBy: string | null
  addedAt: string
  /** Tabs set apart from the role ("advanced"); none for a manager. */
  overrides?: PfOverrides
}

function pfMembersIn(project: PfSnapshot): Record<string, PfMember> {
  const out: Record<string, PfMember> = {}
  const raw = project.data.members
  if (raw && typeof raw === 'object' && !Array.isArray(raw))
    for (const [uid, m] of Object.entries(raw)) {
      if (!m || typeof m !== 'object' || Array.isArray(m) || !pfIsRole(m.role)) continue
      const overrides = m.role === 'manager' ? {} : pfOverridesOf(m.overrides)
      out[uid] = { role: m.role, addedBy: typeof m.addedBy === 'string' ? m.addedBy : null, addedAt: String(m.addedAt ?? ''), ...(Object.keys(overrides).length ? { overrides } : {}) }
    }
  return out
}

/** The project's people as stored: the map and the list it is searched by, always together. */
function pfMembersData(members: Record<string, PfMember>): PfFields {
  const map: PfFields = {}
  for (const [uid, m] of Object.entries(members)) map[uid] = { role: m.role, addedBy: m.addedBy, addedAt: m.addedAt, overrides: m.role === 'manager' ? {} : { ...(m.overrides ?? {}) } }
  return { members: map, memberUids: Object.keys(members).sort() }
}

function pfCompanyRoleIn(company: PfSnapshot | null, uid: string): PfCompanyRole | null {
  const raw = company?.data.members
  const role = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw[uid] : null
  return pfIsCompanyRole(role) ? role : null
}

/** The project and the person's role in it: their own, or manager for its company's owner and
 *  admins; and what each tab is for them (null when they are not in it). */
async function pfProjectWithRole(store: PfStore, projectId: string, uid: string): Promise<{ project: PfSnapshot; role: PfRole | null; tabs: PfTabs | null } | null> {
  if (!pfIsId(projectId)) return null
  const project = await store.get(pfPath('projects', projectId))
  if (!project) return null
  const companyId = String(project.data.companyId ?? '')
  const company = companyId ? await store.get(pfPath('companies', companyId)) : null
  const c = pfCompanyRoleIn(company, uid)
  const member = pfMembersIn(project)[uid]
  const role: PfRole | null = c === 'owner' || c === 'admin' ? 'manager' : (member?.role ?? null)
  return { project, role, tabs: role ? pfTabsFor(role, role === 'manager' ? {} : member?.overrides) : null }
}

const pfRoleIn = async (store: PfStore, projectId: string, uid: string) => (await pfProjectWithRole(store, projectId, uid))?.role ?? null

interface PfCompany {
  id: string
  name: string
  role: PfCompanyRole
}

async function pfCompaniesOf(store: PfStore, uid: string): Promise<PfCompany[]> {
  const found = await store.query('companies', [['memberUids', 'array-contains', uid]])
  found.sort((a, b) => String(a.data.createdAt ?? '').localeCompare(String(b.data.createdAt ?? '')))
  return found.flatMap((c) => {
    const role = pfCompanyRoleIn(c, uid)
    return role ? [{ id: c.id, name: String(c.data.name ?? ''), role }] : []
  })
}

/** Records the person and makes sure they have a company of their own; returns their companies. */
async function pfArrive(store: PfStore, who: PfIdentity, now: number): Promise<PfCompany[]> {
  await pfTouchUser(store, who, now)
  const companies = await pfCompaniesOf(store, who.uid)
  if (companies.some((c) => c.role === 'owner')) return companies
  // Its id comes from the account, so two first visits at once make one company, not two.
  await pfCreateIfMissing(store, pfPath('companies', `own_${who.uid}`), {
    name: who.name ? `ההפקות של ${who.name}` : 'ההפקות שלי',
    createdBy: who.uid,
    createdAt: pfIso(now),
    members: { [who.uid]: 'owner' },
    memberUids: [who.uid],
  })
  return pfCompaniesOf(store, who.uid)
}

interface PfProjectRow {
  id: string
  companyId: string
  name: string
  type: PfProjectType
  role: PfRole
  createdAt: string
  updatedAt: string
  archived: boolean
}

const pfRowOf = (p: PfSnapshot, role: PfRole): PfProjectRow => ({
  id: p.id,
  companyId: String(p.data.companyId ?? ''),
  name: String(p.data.name ?? ''),
  type: pfIsProjectType(p.data.type) ? p.data.type : 'feature',
  role,
  createdAt: String(p.data.createdAt ?? ''),
  updatedAt: String(p.data.updatedAt ?? ''),
  archived: p.data.archived === true,
})

async function pfProjectsOf(store: PfStore, uid: string): Promise<PfProjectRow[]> {
  const companies = await pfCompaniesOf(store, uid)
  const running = companies.filter((c) => c.role === 'owner' || c.role === 'admin').map((c) => c.id)
  const lists = await Promise.all([
    store.query('projects', [['memberUids', 'array-contains', uid]]),
    // `in` takes up to 30 values at a time.
    ...Array.from({ length: Math.ceil(running.length / 30) }, (_, i) => store.query('projects', [['companyId', 'in', running.slice(i * 30, i * 30 + 30)]])),
  ])
  const rows = new Map<string, PfProjectRow>()
  for (const p of lists.flat()) {
    if (rows.has(p.id)) continue
    const role = running.includes(String(p.data.companyId)) ? 'manager' : pfMembersIn(p)[uid]?.role
    if (role) rows.set(p.id, pfRowOf(p, role))
  }
  return [...rows.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/** A new project in one of the person's companies, with them as its manager. The app may propose
 *  the id (a project made on a computer before it went to the cloud); it must be nobody's yet. */
async function pfCreateProject(store: PfStore, who: PfIdentity, input: { id?: unknown; name?: unknown; type?: unknown; companyId?: unknown }, now: number): Promise<PfProjectRow> {
  const name = String(input.name ?? '').trim().slice(0, 200)
  if (!name) throw new PfRefused(400, 'לפרויקט צריך שם.')
  if (!pfIsProjectType(input.type)) throw new PfRefused(400, 'סוג פרויקט לא מוכר.')
  const type = input.type
  const companies = await pfArrive(store, who, now)
  const company = typeof input.companyId === 'string' ? companies.find((c) => c.id === input.companyId) : companies.find((c) => c.role === 'owner')
  if (!company) throw new PfRefused(403, 'אין לך גישה לחברה הזאת.')
  if (company.role === 'member') throw new PfRefused(403, 'רק מנהלי החברה פותחים בה פרויקטים.')
  const id = input.id === undefined || input.id === null ? pfRandomId() : input.id
  if (!pfIsId(id)) throw new PfRefused(400, 'מזהה לא תקין.')
  const at = pfIso(now)
  try {
    // The project and its own document in one write that holds only if neither was there.
    await store.commit([
      { op: 'create', path: pfPath('projects', id), data: { companyId: company.id, name, type, createdBy: who.uid, createdAt: at, updatedAt: at, archived: false, ...pfMembersData({ [who.uid]: { role: 'manager', addedBy: who.uid, addedAt: at } }) } },
      { op: 'create', path: pfPath('documents', id), data: { projectId: id, kind: 'project', createdBy: who.uid, createdAt: at } },
    ])
  } catch (err) {
    if (err instanceof PfConflict) throw new PfRefused(409, 'המזהה הזה כבר תפוס.')
    throw err
  }
  return { id, companyId: company.id, name, type, role: 'manager', createdAt: at, updatedAt: at, archived: false }
}

async function pfUpdateProject(store: PfStore, uid: string, id: string, patch: { name?: unknown; type?: unknown; archived?: unknown }, now: number): Promise<void> {
  if (!pfAtLeast(await pfRoleIn(store, id, uid), 'manager')) throw new PfRefused(403, 'רק מנהל הפרויקט יכול לשנות אותו.')
  const data: PfFields = { updatedAt: pfIso(now) }
  if (typeof patch.name === 'string') {
    const name = patch.name.trim().slice(0, 200)
    if (!name) throw new PfRefused(400, 'לפרויקט צריך שם.')
    data.name = name
  }
  if (patch.type !== undefined) {
    if (!pfIsProjectType(patch.type)) throw new PfRefused(400, 'סוג פרויקט לא מוכר.')
    data.type = patch.type
  }
  if (typeof patch.archived === 'boolean') data.archived = patch.archived
  await store.commit([{ op: 'update', path: pfPath('projects', id), data }])
}

/** Marks a project as worked on (the home screen sorts by it); a visit minutes after the last writes nothing. */
async function pfTouchProject(store: PfStore, id: string, since: string, now: number): Promise<void> {
  if (since && now - Date.parse(since) < PF_TOUCH_EVERY) return
  try {
    await store.commit([{ op: 'update', path: pfPath('projects', id), data: { updatedAt: pfIso(now) } }])
  } catch (err) {
    if (!(err instanceof PfConflict)) throw err
  }
}

interface PfPendingInvite {
  token: string
  email: string
  role: PfRole
  overrides: PfOverrides
  expiresAt: string
}

async function pfPendingInvites(store: PfStore, projectId: string, now: number): Promise<PfPendingInvite[]> {
  const found = await store.query('invites', [['projectId', '==', projectId]])
  return found
    .filter((i) => !i.data.usedAt && Date.parse(String(i.data.expiresAt)) > now && pfIsRole(i.data.role))
    .sort((a, b) => String(a.data.createdAt).localeCompare(String(b.data.createdAt)))
    .map((i) => ({ token: i.id, email: String(i.data.email ?? ''), role: i.data.role as PfRole, overrides: pfOverridesOf(i.data.overrides), expiresAt: String(i.data.expiresAt) }))
}

async function pfMembersOf(store: PfStore, uid: string, projectId: string, now: number) {
  const found = await pfProjectWithRole(store, projectId, uid)
  if (!found?.role) throw new PfRefused(404, 'הפרויקט לא נמצא.')
  const list = Object.entries(pfMembersIn(found.project)).sort(([, a], [, b]) => a.addedAt.localeCompare(b.addedAt))
  const got = await store.getAll(list.map(([u]) => pfPath('accounts', u)))
  const accounts = new Map(got.filter((s): s is PfSnapshot => !!s).map((s) => [s.id, pfAccountOf(s)]))
  const members = list.map(([u, m]) => ({ uid: u, email: accounts.get(u)?.email ?? '', name: accounts.get(u)?.name ?? '', role: m.role, overrides: m.overrides ?? {}, tabs: pfTabsFor(m.role, m.overrides), addedAt: m.addedAt }))
  // Who has an invitation waiting is the manager's business only.
  return { members, invites: pfAtLeast(found.role, 'manager') ? await pfPendingInvites(store, projectId, now) : [] }
}

/** Changes a project's people: `change` gets them as they are now and returns them changed (or
 *  throws). Only a manager may, unless `notManager` is null (someone leaving by themselves). */
async function pfChangeMembers(store: PfStore, projectId: string, actor: string, notManager: string | null, change: (members: Record<string, PfMember>) => Record<string, PfMember>): Promise<void> {
  await pfAtomically(async () => {
    const found = await pfProjectWithRole(store, projectId, actor)
    if (!found) throw new PfRefused(404, 'הפרויקט לא נמצא.')
    if (notManager && !pfAtLeast(found.role, 'manager')) throw new PfRefused(403, notManager)
    const next = change({ ...pfMembersIn(found.project) })
    await store.commit([{ op: 'update', path: found.project.path, data: pfMembersData(next), ifVersion: found.project.version }])
  })
}

const pfManagers = (members: Record<string, PfMember>) => Object.values(members).filter((m) => m.role === 'manager').length

async function pfCreateInvite(store: PfStore, actor: string, projectId: string, email: string, role: PfRole, overrides: PfOverrides, now: number): Promise<PfPendingInvite> {
  if (!pfAtLeast(await pfRoleIn(store, projectId, actor), 'manager')) throw new PfRefused(403, 'רק מנהל הפרויקט מזמין אנשים.')
  const token = pfRandomId(32)
  const expiresAt = pfIso(now + PF_INVITE_DAYS * 86_400_000)
  const to = email.trim().toLowerCase()
  const kept = role === 'manager' ? {} : overrides
  await store.commit([{ op: 'create', path: pfPath('invites', token), data: { projectId, email: to, role, overrides: { ...kept }, createdBy: actor, createdAt: pfIso(now), expiresAt, usedBy: null, usedAt: null } }])
  return { token, email: to, role, overrides: kept, expiresAt }
}

/** Adds a person by the email of their account; someone who never used the app gets an
 *  invitation link instead. `overrides`: the tabs set apart from the role (advanced). */
async function pfAddMember(store: PfStore, actor: string, projectId: string, emailIn: string, role: PfRole, overridesIn: PfOverrides, now: number) {
  if (!pfAtLeast(await pfRoleIn(store, projectId, actor), 'manager')) throw new PfRefused(403, 'רק מנהל הפרויקט מוסיף אנשים.')
  const email = emailIn.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new PfRefused(400, 'כתובת האימייל לא תקינה.')
  const overrides = role === 'manager' ? {} : overridesIn
  const user = await pfAccountByEmail(store, email)
  if (!user) return { invite: await pfCreateInvite(store, actor, projectId, email, role, overrides, now) }
  let addedAt = pfIso(now)
  await pfChangeMembers(store, projectId, actor, 'רק מנהל הפרויקט מוסיף אנשים.', (members) => {
    const had = members[user.uid]
    if (had) addedAt = had.addedAt
    members[user.uid] = { role, addedBy: had?.addedBy ?? actor, addedAt, overrides }
    if (had?.role === 'manager' && pfManagers(members) < 1) throw new PfRefused(409, 'לפרויקט צריך להישאר מנהל אחד לפחות.')
    return members
  })
  return { member: { uid: user.uid, email: user.email, name: user.name, role, overrides, tabs: pfTabsFor(role, overrides), addedAt } }
}

/** A new role, and the tabs set apart from it (none: every tab as the role says). */
async function pfSetRole(store: PfStore, actor: string, projectId: string, uid: string, role: PfRole, overrides: PfOverrides = {}): Promise<void> {
  await pfChangeMembers(store, projectId, actor, 'רק מנהל הפרויקט משנה תפקידים.', (members) => {
    const current = members[uid]
    if (!current) throw new PfRefused(404, 'האדם הזה לא בפרויקט.')
    members[uid] = { ...current, role, overrides: role === 'manager' ? {} : overrides }
    if (current.role === 'manager' && pfManagers(members) < 1) throw new PfRefused(409, 'לפרויקט צריך להישאר מנהל אחד לפחות.')
    return members
  })
}

async function pfRemoveMember(store: PfStore, actor: string, projectId: string, uid: string): Promise<void> {
  await pfChangeMembers(store, projectId, actor, actor === uid ? null : 'רק מנהל הפרויקט מוציא אנשים.', (members) => {
    const current = members[uid]
    if (!current) throw new PfRefused(404, 'האדם הזה לא בפרויקט.')
    delete members[uid]
    if (current.role === 'manager' && pfManagers(members) < 1) throw new PfRefused(409, 'לפרויקט צריך להישאר מנהל אחד לפחות.')
    return members
  })
}

async function pfCancelInvite(store: PfStore, actor: string, token: string): Promise<void> {
  const invite = pfIsToken(token) ? await store.get(pfPath('invites', token)) : null
  if (!invite) throw new PfRefused(404, 'ההזמנה לא נמצאה.')
  if (!pfAtLeast(await pfRoleIn(store, String(invite.data.projectId), actor), 'manager')) throw new PfRefused(403, 'רק מנהל הפרויקט מבטל הזמנות.')
  if (invite.data.usedAt) return
  try {
    // Only as it was read: an invitation accepted a moment ago stays (it is the record of it).
    await store.commit([{ op: 'delete', path: invite.path, ifVersion: invite.version }])
  } catch (err) {
    if (!(err instanceof PfConflict)) throw err
  }
}

async function pfLiveInvite(store: PfStore, token: string, now: number): Promise<PfSnapshot> {
  const invite = pfIsToken(token) ? await store.get(pfPath('invites', token)) : null
  if (!invite || !pfIsRole(invite.data.role)) throw new PfRefused(404, 'ההזמנה לא נמצאה.')
  if (invite.data.usedAt) throw new PfRefused(410, 'ההזמנה הזאת כבר נוצלה.')
  if (!(Date.parse(String(invite.data.expiresAt)) > now)) throw new PfRefused(410, 'ההזמנה הזאת פגה. אפשר לבקש ממנהל הפרויקט הזמנה חדשה.')
  return invite
}

async function pfInviteInfo(store: PfStore, token: string, now: number) {
  const invite = await pfLiveInvite(store, token, now)
  const [project, sender] = await store.getAll([pfPath('projects', String(invite.data.projectId)), pfPath('accounts', String(invite.data.createdBy))])
  if (!project) throw new PfRefused(404, 'ההזמנה לא נמצאה.')
  const role = invite.data.role as PfRole
  const overrides = pfOverridesOf(invite.data.overrides)
  return { projectId: project.id, projectName: String(project.data.name ?? ''), role, overrides, tabs: pfTabsFor(role, overrides), email: String(invite.data.email ?? ''), from: String(sender?.data.name || sender?.data.email || '') }
}

/** Joins an invitation's project; someone already in it keeps the higher role. The invitation is
 *  marked used in the same write that adds the person, so it is taken once. */
async function pfAcceptInvite(store: PfStore, who: PfIdentity, token: string, now: number): Promise<{ projectId: string; role: PfRole }> {
  await pfArrive(store, who, now)
  return pfAtomically(async () => {
    const invite = await pfLiveInvite(store, token, now)
    const projectId = String(invite.data.projectId)
    const role = invite.data.role as PfRole
    const overrides = role === 'manager' ? {} : pfOverridesOf(invite.data.overrides)
    const found = await pfProjectWithRole(store, projectId, who.uid)
    if (!found) throw new PfRefused(404, 'ההזמנה לא נמצאה.')
    const used: PfWrite = { op: 'update', path: invite.path, data: { usedBy: who.uid, usedAt: pfIso(now) }, ifVersion: invite.version }
    if (pfAtLeast(found.role, role)) {
      await store.commit([used])
      return { projectId, role: found.role! }
    }
    const members = pfMembersIn(found.project)
    members[who.uid] = { role, addedBy: members[who.uid]?.addedBy ?? null, addedAt: members[who.uid]?.addedAt ?? pfIso(now), overrides }
    await store.commit([{ op: 'update', path: found.project.path, data: pfMembersData(members), ifVersion: found.project.version }, used])
    return { projectId, role }
  })
}

/** A tab room's id (PF_ROOMS) read back: what it holds, and the project or script it is named
 *  after. Several readings may fit an id (a script whose id happens to end like a suffix); the
 *  caller takes the first that exists. */
function pfRoomReadings(docId: string): { base: string; kind: PfDocKind; of: 'project' | 'script' }[] {
  return PF_ROOMS.filter((r) => docId.endsWith(r.suffix) && pfIsId(docId.slice(0, -r.suffix.length))).map((r) => ({ base: docId.slice(0, -r.suffix.length), kind: r.kind, of: r.of }))
}

interface PfAccess {
  projectId: string
  kind: PfDocKind
  /** The role on this document (what the sync server enforces). */
  role: PfRole
  /** What each tab of the project is for this person (the app locks its screens by it). */
  tabs: PfTabs
  projectUpdatedAt: string
}

/** What the person may do with a shared document: its project, its kind and their role on it
 *  (null: nothing, they are not let in). A tab room is known by its name; a document nobody
 *  registered yet is registered to `claim` when they may write that kind there — the app opens a
 *  new script or sheet and the server learns of it on its first connection. */
async function pfDocumentAccess(store: PfStore, uid: string, docId: string, claim: { projectId: string; kind: PfDocKind } | null, now: number): Promise<PfAccess | null> {
  if (!pfIsId(docId)) return null
  const grant = (found: { project: PfSnapshot; role: PfRole | null; tabs: PfTabs | null } | null, kind: PfDocKind): PfAccess | null => {
    if (!found?.role || !found.tabs) return null
    const role = pfRoleForKind(found.role, found.tabs, kind)
    return role ? { projectId: found.project.id, kind, role, tabs: found.tabs, projectUpdatedAt: String(found.project.data.updatedAt ?? '') } : null
  }
  const doc = await store.get(pfPath('documents', docId))
  if (doc) {
    const kind = doc.data.kind
    if (!pfIsDocKind(kind)) return null
    return grant(await pfProjectWithRole(store, String(doc.data.projectId), uid), kind)
  }
  for (const r of pfRoomReadings(docId)) {
    if (r.of === 'project') {
      const found = await pfProjectWithRole(store, r.base, uid)
      if (found) return grant(found, r.kind)
    } else {
      const script = await store.get(pfPath('documents', r.base))
      if (script?.data.kind === 'script') return grant(await pfProjectWithRole(store, String(script.data.projectId), uid), r.kind)
    }
  }
  if (!claim || !pfIsId(claim.projectId) || !pfIsDocKind(claim.kind) || claim.kind === 'project') return null
  const found = await pfProjectWithRole(store, claim.projectId, uid)
  // Only someone who may write that kind there brings a new one in.
  const role = found?.role && found.tabs ? pfRoleForKind(found.role, found.tabs, claim.kind) : null
  if (role !== 'editor' && role !== 'manager') return null
  // Two first connections at once: the second finds what the first wrote.
  await pfCreateIfMissing(store, pfPath('documents', docId), { projectId: claim.projectId, kind: claim.kind, createdBy: uid, createdAt: pfIso(now) })
  return pfDocumentAccess(store, uid, docId, null, now)
}

/** Everything the sync server needs to apply an access change at once: the role on every kind
 *  of document of the project (null: closed), and the tabs, for the app. */
async function pfAccessOf(store: PfStore, projectId: string, uid: string): Promise<{ role: PfRole | null; tabs: PfTabs | null; access: Record<string, PfRole | null> }> {
  const found = await pfProjectWithRole(store, projectId, uid)
  const access: Record<string, PfRole | null> = {}
  for (const k of PF_ALL_KINDS) access[k] = found?.role && found.tabs ? pfRoleForKind(found.role, found.tabs, k) : null
  return { role: found?.role ?? null, tabs: found?.tabs ?? null, access }
}

// ---- the requests ----

interface PfContext {
  store: PfStore | null
  /** The account a Frameline ID token stands for; null when it does not check out. Throws when
   *  it cannot be checked right now. */
  verify: (token: string) => Promise<PfIdentity | null>
  /** Frameline's own password-reset email (answers alike for every address). */
  resetPassword: (email: string) => Promise<void>
  /** Tells the sync server that this person's access to this project changed, so the documents
   *  they have open follow at once (read-only, writable, or closed). Never fails the request. */
  notify?: (projectId: string, uid: string) => Promise<void>
  now: number
}

/** Answers one Preframe request: `op` and its fields in `body`, the ID token from the header. */
async function pfHandle(body: Record<string, unknown>, token: string, ctx: PfContext): Promise<{ status: number; body: unknown }> {
  const ok = (b: Record<string, unknown> = {}) => ({ status: 200, body: { ok: true, ...b } })
  const no = (status: number, error: string) => ({ status, body: { ok: false, error } })
  const op = String(body.op ?? '')
  const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : '')
  const { now } = ctx
  try {
    // The one request without an account: someone who cannot sign in asks for a new password.
    if (op === 'password-reset') {
      const email = str('email').trim()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return no(400, 'כתובת האימייל לא תקינה.')
      await ctx.resetPassword(email)
      return ok()
    }
    let who: PfIdentity | null
    try {
      who = token ? await ctx.verify(token) : null
    } catch {
      return no(503, 'לא הצלחנו לבדוק את החשבון כרגע. נסו שוב בעוד רגע.')
    }
    if (!who) return no(401, 'צריך להתחבר מחדש.')
    const store = ctx.store
    if (!store) return no(503, 'השרת עוד לא מוכן לחשבונות. נסו שוב מאוחר יותר.')
    const role = body.role
    switch (op) {
      case 'me': {
        const companies = await pfArrive(store, who, now)
        return ok({ user: { uid: who.uid, email: who.email, name: who.name, emailVerified: who.emailVerified }, companies, projects: await pfProjectsOf(store, who.uid) })
      }
      case 'project-create':
        return ok({ project: await pfCreateProject(store, who, { id: body.id, name: body.name, type: body.type, companyId: body.companyId }, now) })
      case 'project-update':
        await pfTouchUser(store, who, now)
        await pfUpdateProject(store, who.uid, str('projectId'), { name: body.name, type: body.type, archived: body.archived }, now)
        return ok()
      case 'members':
        return ok(await pfMembersOf(store, who.uid, str('projectId'), now))
      case 'member-add':
        if (!pfIsRole(role)) return no(400, 'תפקיד לא מוכר.')
        await pfTouchUser(store, who, now)
        return ok(await pfAddMember(store, who.uid, str('projectId'), str('email'), role, pfOverridesOf(body.overrides), now))
      case 'member-role':
        if (!pfIsRole(role)) return no(400, 'תפקיד לא מוכר.')
        await pfSetRole(store, who.uid, str('projectId'), str('uid'), role, pfOverridesOf(body.overrides))
        await ctx.notify?.(str('projectId'), str('uid')).catch(() => undefined)
        return ok()
      case 'member-remove':
        await pfRemoveMember(store, who.uid, str('projectId'), str('uid'))
        await ctx.notify?.(str('projectId'), str('uid')).catch(() => undefined)
        return ok()
      // The sync server, asked by someone in the project to apply a change at once: what this
      // person may do now, per kind of document (the project's people are no secret to its members).
      case 'role-of': {
        if (!(await pfRoleIn(store, str('projectId'), who.uid))) return no(403, 'אין לך גישה לפרויקט הזה.')
        return ok(await pfAccessOf(store, str('projectId'), str('uid')))
      }
      case 'document-register': {
        const kind = body.kind
        if (!pfIsDocKind(kind) || kind === 'project') return no(400, 'סוג מסמך לא מוכר.')
        const access = await pfDocumentAccess(store, who.uid, str('id'), { projectId: str('projectId'), kind }, now)
        if (!access || access.projectId !== str('projectId')) return no(403, 'אין לך הרשאה ליצור כאן מסמך.')
        return ok()
      }
      case 'invite-info':
        return ok({ invite: await pfInviteInfo(store, str('token'), now) })
      case 'invite-cancel':
        await pfCancelInvite(store, who.uid, str('token'))
        return ok()
      case 'invite-accept':
        return ok(await pfAcceptInvite(store, who, str('token'), now))
      // The real-time sync Worker, with the person's token, as they open a shared document.
      case 'room': {
        await pfTouchUser(store, who, now)
        const kind = body.kind
        const claim = str('projectId') && pfIsDocKind(kind) ? { projectId: str('projectId'), kind } : null
        const access = await pfDocumentAccess(store, who.uid, str('doc'), claim, now)
        if (!access) return no(403, 'אין לך גישה למסמך הזה.')
        if (access.role !== 'viewer') await pfTouchProject(store, access.projectId, access.projectUpdatedAt, now)
        return ok({ uid: who.uid, projectId: access.projectId, kind: access.kind, role: access.role, tabs: access.tabs })
      }
      // The sync server's picture store (Preframe's images in the cloud), with the person's
      // token: anyone in the project reads its pictures; whoever may edit any of its tabs adds.
      case 'asset': {
        const found = await pfProjectWithRole(store, str('projectId'), who.uid)
        if (!found?.role || !found.tabs) return no(403, 'אין לך גישה לפרויקט הזה.')
        const write = found.role === 'manager' || Object.values(found.tabs).some((level) => level === 'edit')
        return ok({ uid: who.uid, write })
      }
      // The AI-pictures Worker, with the person's token.
      case 'quota': {
        await pfTouchUser(store, who, now)
        const plan = await pfPlanOf(store, who.uid, now)
        const month = pfMonthOf(now)
        const used = await pfUsageOf(store, who.uid, month)
        return ok({ uid: who.uid, plan, month, used: used.count, perMonth: PF_PICTURES_A_MONTH[plan] })
      }
      case 'picture-take': {
        const plan = await pfPlanOf(store, who.uid, now)
        return ok(await pfTakePicture(store, who.uid, PF_PICTURES_A_MONTH[plan], now))
      }
      case 'picture-settle':
        await pfSettlePicture(store, who.uid, str('month'), str('id'), body.made === true, Number(body.neurons) || 0, now)
        return ok()
      default:
        return no(404, 'לא נמצא.')
    }
  } catch (err) {
    if (err instanceof PfRefused) return no(err.status, err.message)
    console.error('[preframe]', err)
    return no(500, 'משהו השתבש בשרת. נסו שוב.')
  }
}
// <<< PREFRAME

/** Preframe's database, through a second Firebase app named 'preframe' (Frameline's own app stays
 *  the default one: getFirebase picks it by name). A key of any other project is refused, so a
 *  key pasted into the wrong variable can never point Preframe at Frameline's data. */
let pfStoreCached: PfStore | null | undefined
/** Why there is no database, when there is none: 'no-key' or 'wrong-key'. */
let pfStoreProblem = ''
function preframeStore(): PfStore | null {
  if (pfStoreCached !== undefined) return pfStoreCached
  const raw = process.env.PREFRAME_FIREBASE_SERVICE_ACCOUNT
  let account: { project_id?: string } | null = null
  try {
    account = raw ? (JSON.parse(raw) as { project_id?: string }) : null
  } catch {
    account = null
  }
  if (!account || account.project_id !== PF_PROJECT_ID) {
    if (raw) console.error(`[preframe] PREFRAME_FIREBASE_SERVICE_ACCOUNT is not a key of ${PF_PROJECT_ID}`)
    pfStoreProblem = raw ? 'wrong-key' : 'no-key'
    pfStoreCached = null
    return null
  }
  const app = getApps().find((a) => a.name === 'preframe') ?? initializeApp({ credential: cert(account as Parameters<typeof cert>[0]) }, 'preframe')
  pfStoreCached = pfAdminStore(getFirestore(app))
  return pfStoreCached
}

/** Whether the database can be reached with the key in Vercel: 'ok', 'no-key', 'wrong-key', or
 *  'error:<code>'. No account needed; one read at most every five minutes per server instance. */
let pfHealth: { at: number; state: string } | null = null
async function preframeHealth(): Promise<string> {
  if (pfHealth && Date.now() - pfHealth.at < 5 * 60_000) return pfHealth.state
  const store = preframeStore()
  let state = store ? 'ok' : pfStoreProblem || 'no-key'
  if (store) {
    try {
      await store.get('health/check')
    } catch (err) {
      console.error('[preframe] health', err)
      state = `error:${String((err as { code?: unknown }).code ?? 'unknown')}`
    }
  }
  pfHealth = { at: Date.now(), state }
  return state
}

/** action=preframe — reached from Preframe's desktop app, its browser version and its two
 *  Workers, with the ID token in a header (never cookies), so any origin may ask. */
async function handlePreframe(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type')
  res.setHeader('Access-Control-Max-Age', '86400')
  res.setHeader('Cache-Control', 'no-store')
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' })
  const token = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''
  const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {}
  if (body.op === 'health') return res.status(200).json({ ok: true, database: await preframeHealth() })
  // Sign-up is Frameline's own — a six-digit code by email (refused with 409 when the address
  // already has an account), then the account, made here with its email verified. The same
  // handlers, reached from Preframe with the headers above.
  if (body.op === 'signup-request-code') return handleSignupRequestCode(req, res)
  if (body.op === 'signup-verify-code') return handleSignupVerifyCode(req, res)
  const out = await pfHandle(body, token, {
    store: preframeStore(),
    verify: async (t) => {
      const { getAuth } = await import('firebase-admin/auth')
      try {
        const d = await getAuth(getFirebase()).verifyIdToken(t)
        return { uid: d.uid, email: String(d.email ?? '').toLowerCase(), emailVerified: d.email_verified === true, name: typeof d.name === 'string' ? d.name : '' }
      } catch (err) {
        const code = String((err as { code?: unknown }).code ?? '')
        // A bad or expired token is "not signed in"; Google's keys out of reach is "try again".
        if (code.startsWith('auth/') && code !== 'auth/internal-error') return null
        throw err
      }
    },
    resetPassword: async (email) => {
      const r = await fetch(`https://${req.headers.host}/api/reset-password`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) })
      if (r.status >= 500) throw new Error(`reset-password answered ${r.status}`)
    },
    // With the token of whoever made the change: the sync server checks it, and asks back here
    // what the role is now (op role-of), so nothing it is told has to be trusted.
    notify: async (projectId, uid) => {
      await fetch('https://sync.framelineapp.com/notify', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, uid }),
        signal: AbortSignal.timeout(4000),
      })
    },
    now: Date.now(),
  })
  return res.status(out.status).json(out.body)
}

/* ─────────────────────────────────────────────────────────────
 *  Dispatcher
 * ───────────────────────────────────────────────────────────── */

export default async function handler(req: VercelRequest, res: VercelResponse) {
  recordVercelInvocation()
  // Action can come from query string or body; both work so the
  // PayPal Dashboard webhook URL can use ?action=webhook in the URL
  // without needing custom body params.
  const action =
    (typeof req.query.action === 'string' ? req.query.action : '') ||
    (typeof (req.body as { action?: string })?.action === 'string'
      ? (req.body as { action: string }).action
      : '')
  // Preframe answers its own preflight (OPTIONS) and keeps to itself.
  if (action === 'preframe') return handlePreframe(req, res)
  // Most actions are POST. `unsubscribe` is the lone exception —
  // it's hit by a GET link inside a marketing email so the
  // recipient can click straight from their inbox. We still reject
  // GETs for anything else to keep the surface area tight.
  // GET is allowed for `unsubscribe` (email link) and `telegram-setup`
  // (one-time webhook registration the operator opens in a browser).
  const getAllowed =
    action === 'unsubscribe' ||
    action === 'telegram-setup' ||
    action === 'get-latest-release'
  if (req.method !== 'POST' && !(req.method === 'GET' && getAllowed)) {
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  // Maintenance mode: short-circuit user-facing data actions while the
  // kill switch is ON. Admin/auth/webhook actions are never in the set,
  // so the operator can always turn it back off.
  if (KILL_BLOCKED_ACTIONS.has(action) && (await isSiteKilled())) {
    return res.status(503).json({
      ok: false,
      maintenance: true,
      error: 'המערכת בתחזוקה זמנית. נסה שוב בעוד כמה דקות.',
    })
  }

  // The cost guards (Firestore daily ceiling + Realtime Database monthly cap)
  // ride on regular traffic — at most every 10 min per server instance,
  // ≤ 2.5 s — so a ceiling trips with nobody watching the dashboard.
  await maybeGuardCosts()

  try {
    switch (action) {
      // Trusted server clock — the desktop app calls this to correct a
      // skewed local clock before stamping lastSeenAt (a wrong clock
      // otherwise made the admin panel show "just now" forever).
      case 'now':
        return res.status(200).json({ ok: true, now: new Date().toISOString() })
      case 'webhook':
        return await handleWebhook(req, res)
      case 'create-subscription':
        return await handleCreateSubscription(req, res)
      case 'payme-status':
        return await handlePaymeStatus(req, res)
      case 'payme-callback':
        return await handlePaymeCallback(req, res)
      case 'enforce-blocks':
        return await handleEnforceBlocks(req, res)
      case 'payme-reconcile':
        return await handlePaymeReconcile(req, res)
      case 'admin-set-payment-provider':
        return await handleAdminSetPaymentProvider(req, res)
      case 'session':
        return await handleSession(req, res)
      case 'restore-session':
        return await handleRestoreSession(req, res)
      case 'sso':
        return await handleSso(req, res)
      case 'status':
        return await handleStatus(req, res)
      case 'cancel':
        return await handleCancel(req, res)
      case 'cancel-preview':
        return await handleCancelPreview(req, res)
      case 'billing-history':
        return await handleBillingHistory(req, res)
      case 'sync-plans':
        return await handleSyncPlans(req, res)
      case 'admin-set-pricing':
        return await handleAdminSetPricing(req, res)
      case 'get-tiers':
        return await handleGetTiers(req, res)
      case 'admin-get-tiers':
        return await handleAdminGetTiers(req, res)
      case 'admin-set-tiers':
        return await handleAdminSetTiers(req, res)
      case 'signup-request-code':
        return await handleSignupRequestCode(req, res)
      case 'signup-verify-code':
        return await handleSignupVerifyCode(req, res)
      case 'verify-existing-request-code':
        return await handleVerifyExistingRequestCode(req, res)
      case 'verify-existing-confirm-code':
        return await handleVerifyExistingConfirmCode(req, res)
      case 'admin-migrate-email-verified':
        return await handleAdminMigrateEmailVerified(req, res)
      case 'admin-send-test-email':
        return await handleAdminSendTestEmail(req, res)
      case 'admin-test-sumit':
        return await handleAdminTestSumit(req, res)
      case 'admin-list-receipts':
        return await handleAdminListReceipts(req, res)
      case 'admin-get-receipts-settings':
        return await handleAdminGetReceiptsSettings(req, res)
      case 'admin-set-receipts-settings':
        return await handleAdminSetReceiptsSettings(req, res)
      case 'admin-casual-report':
        return await handleAdminCasualReport(req, res)
      case 'admin-mark-casual-reported':
        return await handleAdminMarkCasualReported(req, res)
      case 'admin-send-marketing-email':
        return await handleAdminSendMarketingEmail(req, res)
      case 'admin-list-marketing-recipients':
        return await handleAdminListMarketingRecipients(req, res)
      case 'admin-newsletter-presets-list':
        return await handleAdminNewsletterPresetsList(req, res)
      case 'admin-newsletter-preset-save':
        return await handleAdminNewsletterPresetSave(req, res)
      case 'admin-newsletter-preset-delete':
        return await handleAdminNewsletterPresetDelete(req, res)
      case 'unsubscribe':
        return await handleUnsubscribe(req, res)
      case 'update-marketing-opt-in':
        return await handleUpdateMarketingOptIn(req, res)
      case 'mint-renew-token':
        return await handleMintRenewToken(req, res)
      case 'admin-create-referral':
        return await handleAdminCreateReferral(req, res)
      case 'admin-list-referrals':
        return await handleAdminListReferrals(req, res)
      case 'admin-delete-referral':
        return await handleAdminDeleteReferral(req, res)
      case 'admin-referral-report':
        return await handleAdminReferralReport(req, res)
      case 'admin-revenue-report':
        return await handleAdminRevenueReport(req, res)
      case 'admin-overview-stats':
        return await handleAdminOverviewStats(req, res)
      case 'admin-referral-detail':
        return await handleAdminReferralDetail(req, res)
      case 'admin-referral-export':
        return await handleAdminReferralExport(req, res)
      case 'admin-set-referral-credentials':
        return await handleAdminSetReferralCredentials(req, res)
      case 'admin-set-referral-commission':
        return await handleAdminSetReferralCommission(req, res)
      case 'admin-set-referral-visibility':
        return await handleAdminSetReferralVisibility(req, res)
      case 'admin-attribute-referral':
        return await handleAdminAttributeReferral(req, res)
      case 'partner-login':
        return await handlePartnerLogin(req, res)
      case 'partner-stats':
        return await handlePartnerStats(req, res)
      case 'partner-change-password':
        return await handlePartnerChangePassword(req, res)
      case 'partner-accept-terms':
        return await handlePartnerAcceptTerms(req, res)
      case 'admin-grant-pro':
        return await handleAdminGrantPro(req, res)
      case 'admin-2fa-request':
        return await handleAdmin2faRequest(req, res)
      case 'admin-2fa-verify':
        return await handleAdmin2faVerify(req, res)
      case 'admin-passkey-reg-options':
        return await handleAdminPasskeyRegOptions(req, res)
      case 'admin-passkey-reg-verify':
        return await handleAdminPasskeyRegVerify(req, res)
      case 'admin-passkey-auth-options':
        return await handleAdminPasskeyAuthOptions(req, res)
      case 'admin-passkey-auth-verify':
        return await handleAdminPasskeyAuthVerify(req, res)
      case 'admin-passkey-list':
        return await handleAdminPasskeyList(req, res)
      case 'admin-passkey-delete':
        return await handleAdminPasskeyDelete(req, res)
      case 'admin-stepup-options':
        return await handleAdminStepUpOptions(req, res)
      case 'admin-stepup-verify':
        return await handleAdminStepUpVerify(req, res)
      case 'admin-list-users':
        return await handleAdminListUsers(req, res)
      case 'admin-set-user-blocked':
        return await handleAdminSetUserBlocked(req, res)
      case 'admin-set-user-role':
        return await handleAdminSetUserRole(req, res)
      case 'admin-set-user-storage':
        return await handleAdminSetUserStorage(req, res)
      case 'admin-set-user-subscription':
        return await handleAdminSetUserSubscription(req, res)
      case 'admin-clear-user-device':
        return await handleAdminClearUserDevice(req, res)
      case 'admin-delete-user':
        return await handleAdminDeleteUser(req, res)
      case 'admin-approve-trial':
        return await handleAdminApproveTrial(req, res)
      case 'admin-revoke-trial':
        return await handleAdminRevokeTrial(req, res)
      case 'admin-reset-trial':
        return await handleAdminResetTrial(req, res)
      case 'admin-syscheck-create':
        return await handleAdminSyscheckCreate(req, res)
      case 'admin-syscheck-get':
        return await handleAdminSyscheckGet(req, res)
      case 'support-code-identify':
        return await handleSupportCodeIdentify(req, res)
      case 'syscheck-report':
        return await handleSyscheckReport(req, res)
      case 'admin-device-check-create':
        return await handleAdminDeviceCheckCreate(req, res)
      case 'admin-device-check-get':
        return await handleAdminDeviceCheckGet(req, res)
      case 'prefs-pull':
        return await handlePrefsPull(req, res)
      case 'prefs-push':
        return await handlePrefsPush(req, res)
      case 'device-list':
        return await handleDeviceList(req, res)
      case 'device-claim':
        return await handleDeviceClaim(req, res)
      case 'device-release-request-code':
        return await handleDeviceReleaseRequestCode(req, res)
      case 'device-release-confirm':
        return await handleDeviceReleaseConfirm(req, res)
      case 'admin-device-list':
        return await handleAdminDeviceList(req, res)
      case 'admin-device-block':
        return await handleAdminDeviceBlock(req, res, true)
      case 'admin-device-unblock':
        return await handleAdminDeviceBlock(req, res, false)
      case 'admin-device-revoke':
        return await handleAdminDeviceRevoke(req, res)
      case 'admin-set-device-seats':
        return await handleAdminSetDeviceSeats(req, res)
      case 'device-check-report':
        return await handleDeviceCheckReport(req, res)
      case 'admin-list-keys':
        return await handleAdminListKeys(req, res)
      case 'admin-list-subscriptions':
        return await handleAdminListSubscriptions(req, res)
      case 'admin-cancel-subscription':
        return await handleAdminCancelSubscription(req, res)
      case 'admin-refund-subscription':
        return await handleAdminRefundSubscription(req, res)
      case 'admin-link-subscription':
        return await handleAdminLinkSubscription(req, res)
      case 'admin-create-key':
        return await handleAdminCreateKey(req, res)
      case 'admin-delete-key':
        return await handleAdminDeleteKey(req, res)
      case 'admin-set-key-expiry':
        return await handleAdminSetKeyExpiry(req, res)
      case 'admin-list-usage-stats':
        return await handleAdminListUsageStats(req, res)
      case 'admin-issue-usage-pull':
        return await handleAdminIssueUsagePull(req, res)
      case 'admin-get-app-config':
        return await handleAdminGetAppConfig(req, res)
      case 'admin-ytdlp-latest':
        return await handleAdminYtdlpLatest(req, res)
      case 'admin-set-app-config':
        return await handleAdminSetAppConfig(req, res)
      case 'admin-create-backup':
        return await handleAdminCreateBackup(req, res)
      case 'admin-run-auto-backup':
        return await handleAdminRunAutoBackup(req, res)
      case 'admin-list-backups':
        return await handleAdminListBackups(req, res)
      case 'admin-delete-backup':
        return await handleAdminDeleteBackup(req, res)
      case 'admin-download-backup':
        return await handleAdminDownloadBackup(req, res)
      case 'admin-upload-backup':
        return await handleAdminUploadBackup(req, res)
      case 'admin-backup-summary':
        return await handleAdminBackupSummary(req, res)
      // One-time: register the alert bot's webhook (admin-gated).
      case 'admin-telegram-setup-webhook':
        return await handleAdminTelegramSetupWebhook(req, res)
      // Same, but self-service via a browser link guarded by the env
      // secret (?secret=…) — no curl/2FA needed for first setup.
      case 'telegram-setup':
        return await handleTelegramSetup(req, res)
      // Telegram inline-button presses land here (self-verified via the
      // secret-token header — NOT admin-gated, Telegram can't carry our
      // session). Powers the backup "📊 פירוט" drill-in.
      case 'telegram-webhook':
        return await handleTelegramWebhook(req, res)
      case 'admin-restore-backup':
        return await handleAdminRestoreBackup(req, res)
      case 'admin-list-client-errors':
        return await handleAdminListClientErrors(req, res)
      case 'admin-export-client-errors':
        return await handleAdminExportClientErrors(req, res)
      case 'admin-get-client-error':
        return await handleAdminGetClientError(req, res)
      case 'admin-resolve-client-error':
        return await handleAdminResolveClientError(req, res)
      case 'admin-delete-client-error':
        return await handleAdminDeleteClientError(req, res)
      case 'admin-clear-client-errors':
        return await handleAdminClearClientErrors(req, res)
      case 'admin-request-log-pull':
        return await handleAdminRequestLogPull(req, res)
      case 'admin-sync-telemetry-export':
        return await handleAdminSyncTelemetryExport(req, res)
      case 'admin-sync-telemetry-clear':
        return await handleAdminSyncTelemetryClear(req, res)
      case 'admin-storage-cleanup':
        return await handleAdminStorageCleanup(req, res)
      case 'admin-users-storage':
        return await handleAdminUsersStorage(req, res)
      case 'admin-presence':
        return await handleAdminPresence(req, res)
      case 'admin-rtdb-usage':
        return await handleAdminRtdbUsage(req, res)
      case 'admin-list-user-storage':
        return await handleAdminListUserStorage(req, res)
      case 'admin-delete-user-object':
        return await handleAdminDeleteUserObject(req, res)
      case 'admin-list-coupons':
        return await handleAdminListCoupons(req, res)
      case 'admin-create-coupon':
        return await handleAdminCreateCoupon(req, res)
      case 'admin-set-coupon-active':
        return await handleAdminSetCouponActive(req, res)
      case 'admin-delete-coupon':
        return await handleAdminDeleteCoupon(req, res)
      case 'admin-set-terms':
        return await handleAdminSetTerms(req, res)
      case 'admin-set-privacy':
        return await handleAdminSetPrivacy(req, res)
      case 'admin-set-accessibility':
        return await handleAdminSetAccessibility(req, res)
      case 'admin-set-partner-terms':
        return await handleAdminSetPartnerTerms(req, res)
      case 'admin-list-feedback':
        return await handleAdminListFeedback(req, res)
      case 'admin-set-feedback-resolved':
        return await handleAdminSetFeedbackResolved(req, res)
      case 'admin-delete-feedback':
        return await handleAdminDeleteFeedback(req, res)
      case 'admin-reply-feedback':
        return await handleAdminReplyFeedback(req, res)
      case 'track-pageview':
        return handleTrackPageview(req, res)
      case 'admin-pageviews':
        return await handleAdminPageViews(req, res)
      case 'get-popup':
        return await handleGetPopup(req, res)
      case 'admin-upload-popup-image':
        return await handleAdminUploadPopupImage(req, res)
      case 'admin-set-popup':
        return await handleAdminSetPopup(req, res)
      case 'get-pricing':
        return await handleGetPricing(req, res)
      case 'coupon-check':
        return await handleCouponCheck(req, res)
      case 'submit-contact':
        return await handleSubmitContact(req, res)
      case 'get-terms':
        return await handleGetTerms(req, res)
      case 'get-privacy':
        return await handleGetPrivacy(req, res)
      case 'get-latest-release':
        return await handleGetLatestRelease(req, res)
      case 'get-partner-terms':
        return await handleGetPartnerTerms(req, res)
      default:
        return res
          .status(400)
          .json({ ok: false, error: `unknown action: ${action || '(empty)'}` })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'שגיאה לא ידועה'
    console.error(`[paypal/${action}] failed:`, err)
    // Push a (throttled) alert so a server-side 500 isn't silent.
    if (alertNotThrottled(`err:${action}`)) {
      await sendTelegramAlert(
        `🔴 שגיאת שרת ב-API\nפעולה: ${action || '(empty)'}\n${message}`,
      )
    }
    return res.status(500).json({ ok: false, error: message })
  }
}

/* ─────────────────────────────────────────────────────────────
 *  Webhook (action=webhook)
 *
 *  See the original /api/paypal-webhook.ts (pre-consolidation)
 *  for the full design notes. Identical behaviour: PayPal POSTs
 *  signed events; we verify with PayPal's verify endpoint, dedupe
 *  by event id in Firestore, and update the productKey for the
 *  subscription accordingly.
 * ───────────────────────────────────────────────────────────── */

interface PayPalWebhookEvent {
  id: string
  event_type: string
  resource_type?: string
  create_time?: string
  resource?: Record<string, unknown>
}

/** What handling a webhook came to. `retry` = it couldn't be finished now but
 *  may be in a minute (PayPal or Firestore down, a payment PayPal doesn't show
 *  yet): we answer with an error, and PayPal delivers the event again — up to
 *  25 times over 3 days. Everything a handler does must therefore be safe to
 *  repeat. `quiet` = an expected retry, nothing to tell the owner. */
type WebhookResult = { ok: boolean; summary: string; error?: string; retry?: boolean; quiet?: boolean }

/* ─────────────────────────────────────────────────────────────
 *  PayMe — the second payment company
 *
 *  Every billing rule in this file (prices, coupons, plan changes, refunds,
 *  the ledger, emails) speaks PayPal. PayMe is plugged in UNDER those rules,
 *  not beside them, so there is one set of rules to test:
 *   - A PayMe customer's subscription has an id of OUR making, `PM-…`, with a
 *     document in `paymeSubs`. paypalCall() sees such an id (or a PayMe sale
 *     id) and answers from PayMe, in PayPal's shape — see paymeAdapter().
 *   - What happens at PayMe (a renewal, a refund, a failed charge, the end of
 *     a subscription) is turned into the PayPal event that means the same,
 *     and goes through processBillingEvent() like any other.
 *
 *  How a purchase works: the card is typed into PayMe's own fields inside our
 *  page (it never reaches us), the browser hands us a token, the server
 *  charges the first period and then opens a PayMe subscription that starts
 *  when that period ends. PayMe charges the renewals by itself.
 *
 *  What PayMe says is never taken from a callback or from the browser: both
 *  only make us ask PayMe again (syncPayme). Callbacks come three times in 90
 *  seconds and then never again, so the daily job asks about everyone too.
 *  PayMe has no idempotency keys, so nothing here is sent twice blindly: a
 *  sale is created before it is paid, a subscription is looked up by our id
 *  before it is created, a refund is noted before it is sent.
 * ───────────────────────────────────────────────────────────── */
type PaymeConfig = { base: string; seller: string; publicKey: string; test: boolean }

/** null = PayMe can't be used here. Test keys work only against the local
 *  Firestore emulator: a test card must never buy a real subscription. */
function paymeConfig(): PaymeConfig | null {
  const seller = (process.env.PAYME_SELLER_ID || '').trim()
  const publicKey = (process.env.PAYME_PUBLIC_KEY || '').trim()
  if (!seller || !publicKey) return null
  const test = (process.env.PAYME_ENV || '').trim() !== 'live'
  if (test && !process.env.FIRESTORE_EMULATOR_HOST) return null
  return { base: test ? 'https://sandbox.payme.io/api/' : 'https://live.payme.io/api/', seller, publicKey, test }
}

/** `code` = PayMe refused, with its error code; null = we don't know whether
 *  the request was carried out (network, timeout, an answer that isn't JSON). */
class PaymeError extends Error {
  code: number | null
  details: string
  constructor(path: string, code: number | null, details: string) {
    super(`PayMe ${path} failed: ${code ?? 'no answer'} — ${details}`)
    this.code = code
    this.details = details
  }
}

type PaymeAnswer = Record<string, unknown> & {
  status_code?: number
  status_error_code?: number
  status_error_details?: string
}

/** One PayMe call. The seller id is a secret: it is added here and never logged. */
async function paymeCall<T = PaymeAnswer>(path: string, body: Record<string, unknown>): Promise<T & PaymeAnswer> {
  const cfg = paymeConfig()
  if (!cfg) throw new PaymeError(path, null, 'PayMe is not configured')
  let parsed: PaymeAnswer
  try {
    const r = await fetch(cfg.base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ seller_payme_id: cfg.seller, language: 'he', ...body }),
      signal: AbortSignal.timeout(20_000),
    })
    parsed = (await r.json()) as PaymeAnswer
  } catch (err) {
    throw new PaymeError(path, null, err instanceof Error ? err.name : 'network')
  }
  if (typeof parsed?.status_code !== 'number') throw new PaymeError(path, null, 'unexpected answer')
  // 5 = the buyer has to confirm with the bank (3D Secure); pay-sale handles it.
  if (parsed.status_code !== 0 && parsed.status_code !== 5) {
    throw new PaymeError(path, Number(parsed.status_error_code) || -1, String(parsed.status_error_details || ''))
  }
  return parsed as T & PaymeAnswer
}

type PaymeSale = {
  sale_payme_id: string
  sale_status: string
  sale_price: number
  sale_currency: string
  sale_created?: string
  sale_paid_date?: string | null
  sale_vat?: string | number | null
  sale_error_text?: string | null
  sale_fees?: { sale_processing_fee_total?: number; sale_processing_charge?: string | number } | null
}
type PaymeSub = {
  sub_payme_id: string
  sub_payme_code: number
  sub_status: number
  sub_price: number
  sub_next_date?: string | null
  sub_prev_date?: string | null
}
const paymeSales = async (q: Record<string, unknown>) =>
  (await paymeCall<{ items?: PaymeSale[] }>('get-sales', q)).items ?? []
const paymeSubsAt = async (q: Record<string, unknown>) =>
  (await paymeCall<{ items?: PaymeSub[] }>('get-subscriptions', q)).items ?? []

/** What is known about one PayMe purchase. `id` is the subscription id used
 *  everywhere else (keys, ledger, session). */
type PaymeDoc = {
  id: string
  email: string
  name: string
  tier: string
  plan: 'monthly' | 'yearly'
  currency: string
  /** charged at checkout (0 = nothing now) and every period after it */
  firstCharge: number
  recurring: number
  /** the plan change waits for the paid period to end */
  scheduled: boolean
  /** the first renewal is due on this day (moved to one PayMe accepts) */
  nextFrom: string
  startAt: string
  paidUntil: string
  state: 'paying' | 'challenge' | 'declined' | 'paid' | 'active'
  error?: string | null
  redirectUrl?: string | null
  createdAt: string
  saleId?: string | null
  paidAt?: string | null
  fee?: number
  /** the card's token — kept only until the PayMe subscription exists */
  buyerKey?: string | null
  paymeSubId?: string | null
  paymeSubCode?: number | null
  subErrorAt?: string | null
  activatedAt?: string | null
  /** stopped by us */
  cancelled?: boolean
  /** a renewal failed and wasn't paid since */
  failing?: boolean
  /** nothing more will happen here */
  ended: boolean
  /** renewals and refunds already passed on */
  seen?: string[]
  nextAt?: string | null
  syncedAt?: string | null
}
const paymeRef = (id: string) => getDb().collection('paymeSubs').doc(id)
const isPaymeSub = (id: unknown): id is string => typeof id === 'string' && /^PM-[0-9A-F]{32}$/.test(id)
const isPaymeSale = (id: string) => /^SALE\d+-[0-9A-Z]+-/i.test(id)

const PAYME_PAID = new Set(['completed', 'partial-refund', 'partial-chargeback'])
const PAYME_TAKEN_BACK = new Set(['refunded', 'partial-refund', 'chargeback', 'partial-chargeback'])
/** PayMe charges less than this for nothing (in the currency's main unit). */
const PAYME_MIN = 5

/* PayMe's dates are Israel local time. */
const IL_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jerusalem',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
})
function israelParts(ms: number): { y: number; m: number; d: number; asUtc: number } {
  const p: Record<string, number> = {}
  for (const x of IL_CLOCK.formatToParts(ms)) if (x.type !== 'literal') p[x.type] = Number(x.value)
  return { y: p.year, m: p.month, d: p.day, asUtc: Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) }
}
function israelTime(y: number, m: number, d: number, h = 0, min = 0, s = 0): Date {
  const want = Date.UTC(y, m - 1, d, h, min, s)
  let t = want - 2 * 3_600_000
  for (let i = 0; i < 2; i++) t += want - israelParts(t).asUtc
  return new Date(t)
}
function paymeTime(s: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)/.exec(s || '')
  return m ? israelTime(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]).toISOString() : null
}

/** The day of the first renewal, and until when the customer is covered.
 *  PayMe charges a monthly subscription on days 1–28 only, so a period ending
 *  on the 29th–31st is charged on the 1st — later, never earlier. The charge
 *  is made in the morning; access runs to the end of that day, so it never
 *  drops between the two. */
function paymeSchedule(from: Date, nowMs: number): { date: string; chargeAt: string; paidUntil: string } {
  let { y, m, d } = israelParts(Math.max(from.getTime(), nowMs + DAY_MS))
  if (d > 28) {
    d = 1
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  const two = (n: number) => String(n).padStart(2, '0')
  return {
    date: `${two(d)}/${two(m)}/${y}`,
    chargeAt: israelTime(y, m, d, 8).toISOString(),
    paidUntil: israelTime(y, m, d, 23, 59, 59).toISOString(),
  }
}

/** PayMe's own cost of a sale: percentage + fixed part, VAT included. */
function paymeFee(s: PaymeSale): number {
  const pct = (Number(s.sale_fees?.sale_processing_fee_total) || 0) / 100
  const fixed = Number(s.sale_fees?.sale_processing_charge) || 0
  return round2((pct + fixed) * (1 + (Number(s.sale_vat) || 0)))
}

const paymeCallbackKey = (id: string) =>
  crypto.createHmac('sha256', tokenSecret()).update(`payme-callback:${id}`).digest('hex').slice(0, 40)
/** Where PayMe tells us something changed. It must be a public address, so
 *  there is none in local runs. */
function paymeCallbackUrl(id: string): string | undefined {
  if (paymeConfig()?.test) return undefined
  return `${WEBSITE_BASE}/api/paypal?action=payme-callback&id=${id}&k=${paymeCallbackKey(id)}`
}

/** PayMe answers in PayPal's shape for our PM- subscriptions and PayMe sales.
 *  null = not PayMe's, ask PayPal. */
async function paymeAdapter(
  method: string,
  path: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<{ value: unknown } | null> {
  const refund = /^\/v[12]\/payments\/(?:captures|sale)\/([^/]+)\/refund$/.exec(path)
  if (refund) {
    const saleId = decodeURIComponent(refund[1])
    if (!isPaymeSale(saleId)) return null
    const a = (body as { amount?: { value?: string; total?: string } })?.amount
    const amount = Number(a?.value ?? a?.total)
    return { value: { id: await paymeRefund(saleId, amount, headers?.['PayPal-Request-Id'] || `refund-${saleId}-${amount}`) } }
  }
  const plan = /^\/v1\/billing\/plans\/PLAN-(PM-[0-9A-F]{32})$/.exec(path)
  const sub = /^\/v1\/billing\/subscriptions\/(PM-[0-9A-F]{32})(\/cancel|\/transactions\?.*)?$/.exec(path)
  if (!plan && !sub) return null
  const id = (plan || sub)![1]
  const d = (await paymeRef(id).get()).data() as PaymeDoc | undefined
  if (!d) throw new Error(`PayMe subscription ${id} failed: 404 — [RESOURCE_NOT_FOUND]`)

  if (plan) {
    const cycle = (tenure_type: string, price: number) => ({
      tenure_type,
      frequency: { interval_unit: d.plan === 'yearly' ? 'YEAR' : 'MONTH', interval_count: 1 },
      pricing_scheme: { fixed_price: { value: price.toFixed(2), currency_code: d.currency } },
    })
    const intro = !d.scheduled && d.firstCharge > 0 && d.firstCharge < d.recurring
    return {
      value: {
        id: `PLAN-${id}`,
        billing_cycles: [...(intro ? [cycle('TRIAL', d.firstCharge)] : []), cycle('REGULAR', d.recurring)],
      },
    }
  }

  if (sub![2] === '/cancel') {
    await paymeStop(d)
    return { value: undefined }
  }

  if (sub![2]) {
    const [first, renewals] = await Promise.all([
      d.saleId ? paymeSales({ sale_payme_id: d.saleId }) : [],
      d.paymeSubCode ? paymeSales({ sale_type: 3, sale_parent_code: d.paymeSubCode }) : [],
    ])
    const status: Record<string, string> = {
      completed: 'COMPLETED',
      'partial-refund': 'PARTIALLY_REFUNDED',
      'partial-chargeback': 'PARTIALLY_REFUNDED',
      refunded: 'REFUNDED',
      chargeback: 'REFUNDED',
    }
    return {
      value: {
        transactions: [...first, ...renewals]
          .filter((s) => status[s.sale_status])
          .map((s) => ({
            id: s.sale_payme_id,
            status: status[s.sale_status],
            amount_with_breakdown: {
              gross_amount: { value: (s.sale_price / 100).toFixed(2), currency_code: s.sale_currency },
            },
            payer_email: d.email,
            time: paymeTime(s.sale_paid_date) || paymeTime(s.sale_created) || d.createdAt,
          })),
      },
    }
  }

  // The state. Paid (or, for a change that starts later, set up at PayMe)
  // counts as active: the key is made as soon as the money is in.
  let status = d.firstCharge > 0 ? (d.paidAt ? 'ACTIVE' : 'APPROVAL_PENDING') : d.paymeSubId ? 'ACTIVE' : 'APPROVAL_PENDING'
  if (d.cancelled || d.ended) status = 'CANCELLED'
  else if (d.paymeSubId && d.activatedAt) {
    const live = (await paymeSubsAt({ sub_payme_id: d.paymeSubId }))[0]
    if (live) status = live.sub_status === 5 ? 'CANCELLED' : live.sub_status === 6 ? 'EXPIRED' : live.sub_status === 4 ? 'SUSPENDED' : 'ACTIVE'
  }
  const [given_name, ...rest] = d.name.split(' ')
  return {
    value: {
      id,
      plan_id: `PLAN-${id}`,
      status,
      ...(d.scheduled ? { start_time: d.startAt } : {}),
      paid_until: d.paidUntil,
      paid_through: d.nextFrom,
      billing_info: d.paidAt ? { last_payment: { amount: { value: d.firstCharge.toFixed(2) } } } : {},
      subscriber: { email_address: d.email, name: { given_name, surname: rest.join(' ') } },
    },
  }
}

/** Stops the renewals. Throws like PayPal does: SUBSCRIPTION_STATUS_INVALID
 *  when it was already over, anything else when it may still be charging. */
async function paymeStop(d: PaymeDoc): Promise<void> {
  const ref = paymeRef(d.id)
  const over = () => new Error(`PayMe cancel ${d.id} failed: [SUBSCRIPTION_STATUS_INVALID]`)
  if (d.ended && d.activatedAt) throw over()
  // Created a moment ago and not noted yet, or never created at all.
  const subId = d.paymeSubId || (await paymeSubsAt({ subscription_id: d.id })).find((s) => s.sub_status !== 5)?.sub_payme_id
  if (subId) {
    try {
      await paymeCall('cancel-subscription', { sub_payme_id: subId })
    } catch (err) {
      const now = (await paymeSubsAt({ sub_payme_id: subId }))[0]
      if (now?.sub_status !== 5 && now?.sub_status !== 6) throw err
      await ref.set({ cancelled: true }, { merge: true })
      if (err instanceof PaymeError && err.code !== null) throw over()
      return
    }
  }
  await ref.set({ cancelled: true, buyerKey: null }, { merge: true })
}

type PaymeTx = { payme_transaction_id: string; transaction_action?: string; transaction_price: number; transaction_status?: string }
/** The money that went back on a sale, one row per refund. */
async function paymeReturns(saleId: string): Promise<PaymeTx[]> {
  const rows = (await paymeCall<{ items?: PaymeTx[] }>('get-transactions', { sale_payme_id: saleId })).items ?? []
  return rows.filter((t) => /refund|chargeback/i.test(t.transaction_action || '') && t.transaction_status !== 'failed')
}

/** Refund part (or all) of a sale, once per request id. The refunds that
 *  exist are noted before the request, so when an answer is lost the next try
 *  can tell whether that refund was made. */
async function paymeRefund(saleId: string, amount: number, requestId: string): Promise<string> {
  const ref = getDb().collection('paymeRefunds').doc(requestId)
  const agorot = Math.round(amount * 100)
  if (!(agorot > 0)) throw new Error('refund without an amount')
  const id = await withDocLock(ref, 'lockAt', async () => {
    const before = (await ref.get()).data() as { refundId?: string; known?: string[] } | undefined
    if (before?.refundId) return before.refundId
    const rows = await paymeReturns(saleId)
    let refundId = before?.known
      ? rows.find((t) => !before.known!.includes(t.payme_transaction_id) && Number(t.transaction_price) === agorot)?.payme_transaction_id
      : undefined
    if (!refundId) {
      await ref.set(
        { saleId, amount, at: new Date().toISOString(), known: rows.map((t) => t.payme_transaction_id) },
        { merge: true },
      )
      const r = await paymeCall<{ payme_transaction_id?: string }>('refund-sale', {
        payme_sale_id: saleId,
        sale_refund_amount: agorot,
      })
      refundId = r.payme_transaction_id || requestId
    }
    await ref.set({ refundId }, { merge: true })
    return refundId
  })
  if (!id) throw new Error('this refund is being made right now')
  return id
}

/** Takes a purchase as far as it can go: is it paid → open the subscription at
 *  PayMe → create or update the key. Every step is safe to repeat. The caller
 *  holds the document's lock. */
async function advancePayme(id: string): Promise<PaymeDoc | null> {
  const ref = paymeRef(id)
  const d = (await ref.get()).data() as PaymeDoc | undefined
  if (!d) return null
  const save = async (patch: Partial<PaymeDoc>) => {
    await ref.set(patch, { merge: true })
    Object.assign(d, patch)
  }

  // 1. The money. Also asked about a declined purchase: PayMe's word is final,
  //    and a payment that did go through must end in a key.
  if (d.firstCharge > 0 && !d.paidAt) {
    const sale = d.saleId ? (await paymeSales({ sale_payme_id: d.saleId }))[0] : undefined
    if (sale && PAYME_PAID.has(sale.sale_status)) {
      if (sale.sale_price !== Math.round(d.firstCharge * 100) || sale.sale_currency !== d.currency) {
        throw new Error(`PayMe sale ${d.saleId}: ${sale.sale_price} ${sale.sale_currency}, expected ${d.firstCharge} ${d.currency}`)
      }
      const fee = paymeFee(sale)
      // Made and sent by the next sync, so the buyer doesn't wait for it.
      await queueReceipt({
        saleId: sale.sale_payme_id,
        subscriptionId: id,
        email: d.email,
        name: d.name,
        amount: d.firstCharge,
        currency: d.currency,
        description: receiptText(d.plan === 'yearly'),
      })
      await save({ state: 'paid', paidAt: paymeTime(sale.sale_paid_date) || new Date().toISOString(), fee, error: null, redirectUrl: null, ended: false })
      await getDb()
        .collection('pendingSubscriptions')
        .doc(id)
        .set({ firstSaleId: d.saleId, firstSaleAmount: d.firstCharge, firstSaleFee: fee }, { merge: true })
    } else {
      if (sale && d.state !== 'declined') {
        await save({ state: 'declined', redirectUrl: null, error: paymeDeclined(sale.sale_error_text) })
        await paymeCountDecline()
      }
      return d
    }
  }
  if (d.firstCharge === 0 && d.state === 'declined') return d

  // 2. The renewals.
  if (!d.paymeSubId && !d.cancelled && d.buyerKey) {
    try {
      let sub = (await paymeSubsAt({ subscription_id: id })).find((s) => s.sub_status !== 5)
      if (!sub) {
        const when = paymeSchedule(new Date(d.nextFrom), Date.now())
        sub = await paymeCall<PaymeSub>('generate-subscription', {
          subscription_id: id,
          sub_price: Math.round(d.recurring * 100),
          sub_currency: d.currency,
          sub_description: `פריימליין ${tierLabelS(d.tier)} · מנוי ${d.plan === 'yearly' ? 'שנתי' : 'חודשי'}`,
          sub_iteration_type: d.plan === 'yearly' ? 4 : 3,
          sub_iterations: -1,
          sub_start_date: when.date,
          buyer_key: d.buyerKey,
          sub_callback_url: paymeCallbackUrl(id),
        })
        if (!sub.sub_payme_id || sub.sub_status === 4) throw new PaymeError('generate-subscription', -1, 'card not accepted')
        await save({ startAt: when.chargeAt, paidUntil: when.paidUntil })
      }
      await save({ paymeSubId: sub.sub_payme_id, paymeSubCode: sub.sub_payme_code, buyerKey: null, subErrorAt: null })
    } catch (err) {
      const refused = err instanceof PaymeError && err.code !== null
      console.error(`[payme] opening the subscription of ${id} failed:`, err instanceof Error ? err.message : err)
      if (d.firstCharge === 0) {
        // Nothing was charged and nothing is set up: the change didn't happen.
        if (refused) await save({ state: 'declined', error: paymeDeclined((err as PaymeError).details), buyerKey: null })
        return d
      }
      // Paid: the customer gets what they paid for, and we go on trying.
      if (!d.subErrorAt) {
        await save({ subErrorAt: new Date().toISOString() })
        await sendTelegramAlert(
          `⚠️ לקוח שילם בפיימי אבל החידוש האוטומטי לא נפתח: ${d.email}\nהוא קיבל את המנוי, וננסה שוב לבד פעם ביום. אם זה לא יסתדר, הוא יצטרך לחדש בעצמו.\nמנוי: ${id}`,
        )
      }
    }
  }

  // 3. The key.
  if (!d.activatedAt) {
    const r = await processBillingEvent({ id: `PM-act-${id}`, event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id } })
    if (r.ok) await save({ activatedAt: new Date().toISOString(), state: 'active' })
  }
  return d
}

/** What the buyer reads when a card is refused — PayMe's own Hebrew reason
 *  when there is one. */
function paymeDeclined(details: string | null | undefined): string {
  const t = (details || '').trim()
  return /[א-ת]/.test(t) && t.length < 160
    ? `${t.replace(/[.\s]+$/, '')}. לא חויבתם.`
    : 'חברת האשראי לא אישרה את החיוב, ולא חויבתם. אפשר לנסות כרטיס אחר.'
}

/** Ask PayMe what happened and pass on whatever is new, as the PayPal event
 *  that means the same. false = something has to be tried again. The caller
 *  holds the document's lock. */
async function syncPayme(id: string, buyerWaits = false): Promise<boolean> {
  const d = await advancePayme(id)
  if (!d) return true
  const ref = paymeRef(id)
  if (!d.activatedAt) {
    // A refusal, or a bank check nobody finished, can still turn into a payment
    // for a while; then it's over.
    if (!d.paidAt && Date.now() - Date.parse(d.createdAt) > 3 * DAY_MS) await ref.set({ ended: true, buyerKey: null }, { merge: true })
    return d.state === 'declined'
  }
  if (d.saleId && !buyerWaits) await runReceipt(d.saleId)
  const [sub, first, renewals] = await Promise.all([
    d.paymeSubId ? paymeSubsAt({ sub_payme_id: d.paymeSubId }).then((x) => x[0]) : undefined,
    d.saleId ? paymeSales({ sale_payme_id: d.saleId }) : [],
    d.paymeSubCode ? paymeSales({ sale_type: 3, sale_parent_code: d.paymeSubCode }) : [],
  ])
  const seen = new Set(d.seen || [])
  let allGood = true
  const pass = async (mark: string, event_type: string, resource: Record<string, unknown>) => {
    const r = await processBillingEvent({ id: `PM-${mark}`, event_type, resource })
    if (r.ok) await ref.set({ seen: FieldValue.arrayUnion(mark) }, { merge: true })
    else allGood = false
    return r.ok
  }

  const at = (s: PaymeSale) => s.sale_paid_date || s.sale_created || ''
  let failing = !!d.failing
  for (const s of renewals.sort((a, b) => at(a).localeCompare(at(b)))) {
    if (seen.has(s.sale_payme_id)) continue
    if (!PAYME_PAID.has(s.sale_status) && !PAYME_TAKEN_BACK.has(s.sale_status)) continue
    const ok = await pass(s.sale_payme_id, 'PAYMENT.SALE.COMPLETED', {
      id: s.sale_payme_id,
      billing_agreement_id: id,
      amount: { total: (s.sale_price / 100).toFixed(2), currency: s.sale_currency },
      transaction_fee: { value: paymeFee(s).toFixed(2), currency: s.sale_currency },
    })
    if (ok) failing = false
  }

  for (const s of [...first, ...renewals]) {
    if (!PAYME_TAKEN_BACK.has(s.sale_status)) continue
    for (const t of await paymeReturns(s.sale_payme_id)) {
      if (seen.has(t.payme_transaction_id)) continue
      if (/^chargeback refund$/i.test(t.transaction_action || '')) {
        await sendTelegramAlert(`ℹ️ פיימי החזירו לנו כסף של חיוב שהוכחש: ${Number(t.transaction_price) / 100} ${s.sale_currency} · ${d.email}\nצריך לתקן את ההכנסות ידנית.`)
        await ref.set({ seen: FieldValue.arrayUnion(t.payme_transaction_id) }, { merge: true })
        continue
      }
      await pass(
        t.payme_transaction_id,
        /chargeback/i.test(t.transaction_action || '') ? 'PAYMENT.SALE.REVERSED' : 'PAYMENT.SALE.REFUNDED',
        {
          id: t.payme_transaction_id,
          sale_id: s.sale_payme_id,
          billing_agreement_id: id,
          amount: { total: (Number(t.transaction_price) / 100).toFixed(2), currency: s.sale_currency },
        },
      )
    }
  }

  let ended = false
  if (sub) {
    if (d.cancelled && ![5, 6].includes(sub.sub_status)) {
      // Asked to stop and still running (it was being created at that moment).
      await paymeCall('cancel-subscription', { sub_payme_id: sub.sub_payme_id })
      ended = true
    } else if (sub.sub_status === 4 || sub.sub_status === 7) {
      // One notice per failed attempt; the customer is written to once.
      const mark = `fail-${id}-${(sub.sub_next_date || sub.sub_prev_date || '').slice(0, 10)}`
      if (!seen.has(mark)) await pass(mark, 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', { id, quiet: failing })
      failing = true
    } else if (sub.sub_status === 5 || sub.sub_status === 6) {
      if (d.cancelled) ended = true
      else {
        // After the last failed attempt PayMe cancels by itself: for us that's
        // an unpaid subscription, not a customer who left.
        const key = await findKeyBySubscription(id)
        const unpaid = failing && key?.data().subscriptionId === id
        ended = await pass(
          `end-${id}`,
          sub.sub_status === 6
            ? 'BILLING.SUBSCRIPTION.EXPIRED'
            : unpaid
              ? 'BILLING.SUBSCRIPTION.SUSPENDED'
              : 'BILLING.SUBSCRIPTION.CANCELLED',
          { id },
        )
      }
    }
  } else if (d.cancelled) ended = true
  await ref.set(
    { failing, ended, nextAt: paymeTime(sub?.sub_next_date) || null, syncedAt: new Date().toISOString() },
    { merge: true },
  )
  return allGood
}
/** null = someone is working on it at this moment. */
const syncPaymeLocked = (id: string, buyerWaits = false) => withDocLock(paymeRef(id), 'lockAt', () => syncPayme(id, buyerWaits))

/** Which company takes NEW purchases — the owner's switch in the admin panel.
 *  People who already pay stay where they are. */
async function paymentProvider(): Promise<'paypal' | 'payme'> {
  if (!paymeConfig()) return 'paypal'
  const v = (await getDb().collection('appConfig').doc('tiers').get()).data()?.paymentProvider
  return v === 'payme' ? 'payme' : 'paypal'
}

/** What the browser needs in order to show the pay button. */
async function publicPayment(): Promise<{ provider: 'paypal' } | { provider: 'payme'; publicKey: string; test: boolean }> {
  const cfg = paymeConfig()
  return cfg && (await paymentProvider()) === 'payme'
    ? { provider: 'payme', publicKey: cfg.publicKey, test: cfg.test }
    : { provider: 'paypal' }
}

function paymeReply(res: VercelResponse, d: PaymeDoc) {
  const base = { ok: true, subscriptionId: d.id }
  if (d.activatedAt || d.paidAt || (d.firstCharge === 0 && d.paymeSubId)) return res.status(200).json({ ...base, state: 'done' })
  if (d.state === 'declined') return res.status(200).json({ ...base, state: 'declined', error: d.error || paymeDeclined('') })
  if (d.state === 'challenge' && d.redirectUrl) return res.status(200).json({ ...base, state: 'challenge', redirectUrl: d.redirectUrl })
  return res.status(200).json({ ...base, state: 'pending' })
}

const paymePurchaseId = (browserId: unknown) => `PM-${String(browserId || '').replace(/-/g, '').toUpperCase()}`
async function paymePurchase(browserId: unknown): Promise<PaymeDoc | undefined> {
  const id = paymePurchaseId(browserId)
  return isPaymeSub(id) ? ((await paymeRef(id).get()).data() as PaymeDoc | undefined) : undefined
}

/** Refused cards, over the whole site. Thieves try out lists of stolen cards
 *  from many addresses at once, which the limits per buyer don't see: the owner
 *  is told early, and past PAYME_DECLINES_STOP in an hour the form pauses. */
const PAYME_DECLINES_TELL = 20
const PAYME_DECLINES_STOP = 50
const paymeDeclinesRef = () => getDb().collection('rateLimits').doc('payme-declines')
async function paymeTooManyDeclines(): Promise<boolean> {
  const x = (await paymeDeclinesRef().get()).data() as { windowStart?: number; count?: number } | undefined
  return !!x && Date.now() - (x.windowStart || 0) < 3_600_000 && (x.count || 0) >= PAYME_DECLINES_STOP
}
async function paymeCountDecline(): Promise<void> {
  try {
    const count = await getDb().runTransaction(async (tx) => {
      const x = (await tx.get(paymeDeclinesRef())).data() as { windowStart?: number; count?: number } | undefined
      const fresh = !x || Date.now() - (x.windowStart || 0) >= 3_600_000
      const n = fresh ? 1 : (x.count || 0) + 1
      tx.set(paymeDeclinesRef(), { windowStart: fresh ? Date.now() : x.windowStart, count: n })
      return n
    })
    if (count === PAYME_DECLINES_TELL || count === PAYME_DECLINES_STOP) {
      await sendTelegramAlert(
        count === PAYME_DECLINES_STOP
          ? `🛑 ${count} כרטיסים נדחו בפיימי בתוך שעה. התשלום באתר הושהה עד סוף השעה.`
          : `⚠️ ${count} כרטיסים נדחו בפיימי בתוך שעה. ייתכן שמישהו מנסה כרטיסים גנובים. אם זה יימשך, התשלום באתר יושהה לבד.`,
      )
    }
  } catch (err) {
    console.error('[payme] counting a refused card failed:', err instanceof Error ? err.message : err)
  }
}

type PaymeCard = {
  /** The purchase's id, made by the browser: pressing twice is one purchase. */
  id?: unknown
  token?: unknown
  /** PayMe's description of the browser, for the bank's check (3D Secure). */
  client?: unknown
  name?: unknown
  /** What the page showed. Nobody is charged more than they were shown. */
  charge?: unknown
  recurring?: unknown
}

/** The purchase itself, after handleCreateSubscription checked everything and
 *  priced it. */
async function paymeCheckout(
  req: VercelRequest,
  res: VercelResponse,
  a: {
    card: PaymeCard
    plan: 'monthly' | 'yearly'
    tier: TierS
    email: string
    currency: string
    quote: CheckoutQuote
    currentExpMs: number
    renewKeyId: string | null
    currentKeySubId: string | null
    linkToUid: string | null
    pending: Record<string, unknown>
  },
) {
  const { card, quote, email } = a
  if ((await paymentProvider()) !== 'payme') {
    return res.status(409).json({ ok: false, error: 'אמצעי התשלום באתר התעדכן. רעננו את הדף ונסו שוב.' })
  }
  const id = paymePurchaseId(card.id)
  const token = String(card.token || '')
  const client = String(card.client || '')
  const name = String(card.name || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!isPaymeSub(id) || !/^[0-9A-Z-]{20,80}$/i.test(token) || client.length < 10 || client.length > 20_000 || !name) {
    return res.status(400).json({ ok: false, error: 'חסרים פרטי תשלום. רעננו את הדף ונסו שוב.' })
  }
  // Under PayMe's minimum: a few shekels of an upgrade are waived; a coupon
  // that brings a price down there can't be sold.
  let firstCharge = quote.firstCharge
  if (firstCharge > 0 && firstCharge < PAYME_MIN) {
    if (quote.change !== 'prorated') return res.status(400).json({ ok: false, error: 'אי אפשר לשלם את המחיר הזה באתר. פנו אלינו ונעזור.' })
    firstCharge = 0
  }
  if (quote.recurring < PAYME_MIN) return res.status(400).json({ ok: false, error: 'אי אפשר לשלם את המחיר הזה באתר. פנו אלינו ונעזור.' })
  if (!(Number(card.charge) >= firstCharge - 0.005) || !(Number(card.recurring) >= quote.recurring - 0.005)) {
    return res.status(409).json({
      ok: false,
      changed: true,
      firstCharge,
      recurring: quote.recurring,
      error: 'המחיר התעדכן מאז שהדף נפתח. לא חויבתם. בדקו את הסכום החדש ואשרו שוב.',
    })
  }
  const ref = paymeRef(id)

  // Stolen cards are tried out on forms like this one.
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32)
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown'
  if (!(await tryRateLimit(`payme-ip-${hash(ip)}`, 15, 3600)) || !(await tryRateLimit(`payme-mail-${hash(email)}`, 10, 3600))) {
    return res.status(429).json({ ok: false, error: 'היו יותר מדי ניסיונות תשלום. נסו שוב בעוד שעה, או פנו אלינו.' })
  }
  if (await paymeTooManyDeclines()) {
    return res.status(429).json({ ok: false, error: 'התשלום באתר מושהה לזמן קצר. לא חויבתם. נסו שוב בעוד שעה, או פנו אלינו.' })
  }

  // One purchase at a time for an e-mail address, and for a key (its owner can
  // type any address).
  const lock = (what: string) => getDb().collection('rateLimits').doc(`payme-buyer-${hash(what)}`)
  const oneAtATime = <T,>(fn: () => Promise<T>) =>
    withDocLock(lock(email), 'lockAt', () => (a.renewKeyId ? withDocLock(lock(`key:${a.renewKeyId}`), 'lockAt', fn) : fn()))
  const done = await oneAtATime(async () => {
    // An earlier press whose answer got lost may have been paid.
    const recent = await getDb().collection('paymeSubs').where('email', '==', email).get()
    for (const x of recent.docs) {
      const p = x.data() as PaymeDoc
      if (p.state !== 'paying' || Date.now() - Date.parse(p.createdAt) > 3_600_000) continue
      await syncPaymeLocked(p.id).catch(() => null)
      const now = (await x.ref.get()).data() as PaymeDoc
      if (now.paidAt) return paymeReply(res, now)
      if (Date.now() - Date.parse(p.createdAt) < 120_000) {
        return res.status(409).json({ ok: false, error: 'התשלום הקודם עדיין בבדיקה. חכו שתי דקות לפני שמנסים שוב, כדי שלא תחויבו פעמיים.' })
      }
    }
    // Bought or changed in another window since this one was priced.
    if (!a.renewKeyId && (await payingKeyOf(a.linkToUid, email))) {
      return res.status(409).json({ ok: false, error: 'כבר יש לכם מנוי פעיל. לא חויבתם שוב.' })
    }
    if (a.renewKeyId) {
      const k = (await getDb().collection('productKeys').doc(a.renewKeyId).get()).data()
      if ((k?.subscriptionId ?? null) !== a.currentKeySubId) {
        return res.status(409).json({ ok: false, error: 'המנוי כבר עודכן בחלון אחר. לא חויבתם שוב. רעננו את הדף.' })
      }
    }

    const nowMs = Date.now()
    const later = quote.start === 'period-end'
    const from = later
      ? new Date(a.currentExpMs)
      : addCalendarSubscriptionPeriod(
          new Date(a.renewKeyId && a.currentExpMs > nowMs ? a.currentExpMs : nowMs),
          a.plan === 'yearly' ? 365 : 30,
        )
    const when = paymeSchedule(from, nowMs)
    const doc: PaymeDoc = {
      id,
      email,
      name,
      tier: a.tier,
      plan: a.plan,
      currency: a.currency,
      firstCharge,
      recurring: quote.recurring,
      scheduled: quote.change === 'scheduled',
      nextFrom: from.toISOString(),
      startAt: when.chargeAt,
      paidUntil: when.paidUntil,
      state: 'paying',
      createdAt: new Date(nowMs).toISOString(),
      buyerKey: token,
      ended: false,
    }
    // Both or neither: two different orders sent under one id must not mix,
    // one's price with the other's plan.
    const both = getDb().batch()
    both.create(ref, doc)
    both.set(getDb().collection('pendingSubscriptions').doc(id), {
      ...a.pending,
      subscriptionId: id,
      planId: `PLAN-${id}`,
      provider: 'payme',
      status: 'APPROVAL_PENDING',
      lockedPrice: firstCharge,
      setupFee: quote.shape === 'setup' ? firstCharge : 0,
    })
    try {
      await both.commit()
    } catch (err) {
      // This very purchase is already running (pressed twice at one moment).
      const running = (await ref.get()).data() as PaymeDoc | undefined
      if (!running) throw err
      return paymeReply(res, running)
    }

    await withDocLock(ref, 'lockAt', async () => {
      if (firstCharge > 0) {
        let saleId = ''
        try {
          const sale = await paymeCall<{ payme_sale_id?: string }>('generate-sale', {
            sale_price: Math.round(firstCharge * 100),
            currency: a.currency,
            product_name: `פריימליין ${tierLabelS(a.tier)} · ${a.plan === 'yearly' ? 'שנתי' : 'חודשי'}`,
            transaction_id: id,
            installments: 1,
            sale_payment_method: 'credit-card',
            sale_callback_url: paymeCallbackUrl(id),
            sale_return_url: `${buyerOrigin(req)}/buy?payme=${id}`,
          })
          saleId = sale.payme_sale_id || ''
        } catch (err) {
          console.error('[payme] generate-sale failed:', err instanceof Error ? err.message : err)
        }
        if (!saleId) {
          // Nothing was charged: the sale is only paid in the next call.
          await ref.set({ state: 'declined', buyerKey: null, error: 'חברת הסליקה לא זמינה כרגע, ולא חויבתם. נסו שוב בעוד רגע.' }, { merge: true })
          return
        }
        await ref.set({ saleId }, { merge: true })
        try {
          const paid = await paymeCall<{ redirect_url?: string }>('pay-sale', {
            payme_sale_id: saleId,
            buyer_key: token,
            meta_data_jwt: client,
          })
          if (paid.status_code === 5) {
            if (!/^https:\/\//.test(paid.redirect_url || '')) throw new PaymeError('pay-sale', null, 'no address for the bank check')
            await ref.set({ state: 'challenge', redirectUrl: paid.redirect_url }, { merge: true })
            return
          }
        } catch (err) {
          const refused = err instanceof PaymeError && err.code !== null
          console.error('[payme] pay-sale failed:', err instanceof Error ? err.message : err)
          if (refused) {
            await ref.set({ state: 'declined', buyerKey: null, error: paymeDeclined((err as PaymeError).details) }, { merge: true })
            await paymeCountDecline()
          }
          // No answer: advancePayme asks PayMe whether it was paid.
        }
      }
      await advancePayme(id)
    })
    return paymeReply(res, (await ref.get()).data() as PaymeDoc)
  })
  return done ?? res.status(409).json({ ok: false, error: 'תשלום אחר מהכתובת הזאת מתבצע ברגע זה. חכו רגע ונסו שוב.' })
}

/** The page asks how a purchase ended (after the bank's check, or when the
 *  answer to the purchase itself got lost). */
async function handlePaymeStatus(req: VercelRequest, res: VercelResponse) {
  const id = (req.body as { id?: unknown })?.id
  if (!isPaymeSub(id)) return res.status(400).json({ ok: false, error: 'bad id' })
  const ref = paymeRef(id)
  const d = (await ref.get()).data() as PaymeDoc | undefined
  if (!d) return res.status(404).json({ ok: false, error: 'לא נמצא תשלום כזה. לא חויבתם.' })
  if (!d.activatedAt && !d.ended && d.state !== 'declined') {
    await syncPaymeLocked(id, true).catch((err) => console.error('[payme] status check failed:', err instanceof Error ? err.message : err))
    return paymeReply(res, (await ref.get()).data() as PaymeDoc)
  }
  return paymeReply(res, d)
}

/** PayMe says something changed. What it says isn't read at all — subscription
 *  notices aren't signed — it only makes us ask. The key in the address keeps
 *  strangers from making us ask. */
async function handlePaymeCallback(req: VercelRequest, res: VercelResponse) {
  const id = req.query.id
  const k = Buffer.from(typeof req.query.k === 'string' ? req.query.k : '')
  const want = Buffer.from(isPaymeSub(id) ? paymeCallbackKey(id) : '')
  if (!isPaymeSub(id) || k.length !== want.length || !crypto.timingSafeEqual(k, want)) {
    return res.status(401).json({ ok: false })
  }
  if (!(await paymeRef(id).get()).exists) return res.status(200).json({ ok: true })
  try {
    // Busy or unfinished → an error, and PayMe calls again in a moment.
    const r = await syncPaymeLocked(id)
    return res.status(r ? 200 : 503).json({ ok: !!r })
  } catch (err) {
    console.error('[payme] callback failed for', id, err instanceof Error ? err.message : err)
    return res.status(503).json({ ok: false })
  }
}

/** Daily: ask PayMe about every purchase that isn't over, in case a callback
 *  was missed. The ones due soonest first, as many as fit in the time. */
async function handlePaymeReconcile(req: VercelRequest, res: VercelResponse) {
  const secret = process.env.CRON_SECRET || ''
  const got = Buffer.from(String(req.headers.authorization || ''))
  const want = Buffer.from(`Bearer ${secret}`)
  if (!secret || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const receipts = issueWaitingReceipts()
  if (!paymeConfig()) return res.status(200).json({ ok: true, checked: 0, receipts: await receipts })
  const open = (await getDb().collection('paymeSubs').where('ended', '==', false).get()).docs
    .map((x) => x.data() as PaymeDoc)
    .sort((a, b) => String(a.nextAt || '').localeCompare(String(b.nextAt || '')))
  const soon = Date.now() + DAY_MS
  const due = open.filter((d) => !d.nextAt || Date.parse(d.nextAt) < soon)
  const rest = open
    .filter((d) => d.nextAt && Date.parse(d.nextAt) >= soon)
    .sort((a, b) => String(a.syncedAt || '').localeCompare(String(b.syncedAt || '')))
  const stopAt = Date.now() + 45_000
  let checked = 0
  const failed: string[] = []
  const queue = [...due, ...rest]
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let d = queue.shift(); d && Date.now() < stopAt; d = queue.shift()) {
        try {
          // A bank check nobody finished isn't a fault.
          if ((await syncPaymeLocked(d.id)) === false && d.state !== 'challenge') failed.push(d.id)
        } catch (err) {
          console.error('[payme] daily check failed for', d.id, err instanceof Error ? err.message : err)
          failed.push(d.id)
        }
        checked++
      }
    }),
  )
  if (failed.length || queue.length) {
    await sendTelegramAlert(
      `⚠️ הבדיקה היומית מול פיימי לא הושלמה: ${failed.length} מנויים עם שגיאה, ${queue.length} שלא הספקנו. ננסה שוב מחר.\n${failed.slice(0, 5).join('\n')}`,
    )
  }
  return res.status(200).json({ ok: true, checked, failed: failed.length, left: queue.length, receipts: await receipts })
}

/** What the admin panel shows next to the switch. */
async function adminPayment() {
  const cfg = paymeConfig()
  return { provider: await paymentProvider(), paymeReady: !!cfg, paymeTest: !!cfg?.test }
}

/** Admin: which company takes new purchases (step-up). PayMe is switched on
 *  only after it answers with the keys that are set. */
async function handleAdminSetPaymentProvider(req: VercelRequest, res: VercelResponse) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const provider = (req.body as { provider?: unknown })?.provider
  if (provider !== 'paypal' && provider !== 'payme') return res.status(400).json({ ok: false, error: 'provider?' })
  if (provider === 'payme') {
    if (!paymeConfig()) {
      return res.status(409).json({ ok: false, error: 'המפתחות של פיימי עוד לא הוגדרו באתר, ולכן אי אפשר לעבור אליה.' })
    }
    try {
      await paymeSales({ transaction_id: 'connection-check' })
    } catch (err) {
      console.error('[payme] connection check failed:', err instanceof Error ? err.message : err)
      return res.status(502).json({ ok: false, error: 'פיימי לא אישרה את המפתחות שהוגדרו באתר. לא שינינו כלום.' })
    }
  }
  await getDb()
    .collection('appConfig')
    .doc('tiers')
    .set({ paymentProvider: provider, paymentProviderAt: new Date().toISOString(), paymentProviderBy: admin }, { merge: true })
  void sendTelegramAlert(`💳 רכישות חדשות באתר עוברות עכשיו דרך ${provider === 'payme' ? 'פיימי' : 'פייפאל'}.`)
  return res.status(200).json({ ok: true, payment: await adminPayment() })
}

async function handleWebhook(req: VercelRequest, res: VercelResponse) {
  const event = req.body as PayPalWebhookEvent
  if (!event || typeof event.id !== 'string' || !event.event_type) {
    return res.status(400).json({ ok: false, error: 'Bad webhook payload' })
  }

  const webhookId = process.env.PAYPAL_WEBHOOK_ID
  if (!webhookId) {
    console.error('[webhook] PAYPAL_WEBHOOK_ID not set — rejecting all events')
    return res.status(500).json({ ok: false, error: 'Webhook not configured' })
  }
  const transmissionId = String(req.headers['paypal-transmission-id'] || '')
  const transmissionTime = String(req.headers['paypal-transmission-time'] || '')
  const certUrl = String(req.headers['paypal-cert-url'] || '')
  const authAlgo = String(req.headers['paypal-auth-algo'] || '')
  const transmissionSig = String(req.headers['paypal-transmission-sig'] || '')
  if (!transmissionId || !transmissionTime || !certUrl || !transmissionSig) {
    return res.status(401).json({ ok: false, error: 'Missing signature headers' })
  }
  const isValid = await verifyWebhookSignature({
    webhookId,
    transmissionId,
    transmissionTime,
    certUrl,
    authAlgo,
    transmissionSig,
    body: event,
  })
  if (!isValid) {
    return res.status(401).json({ ok: false, error: 'Invalid signature' })
  }
  const result = await processBillingEvent(event)
  if (!result.ok && result.retry) {
    return res.status(503).json({ ok: false, status: result.summary })
  }
  return res.status(200).json({ ok: true, status: result.summary })
}

/** Handles one billing event, once — a verified PayPal webhook, or something
 *  that happened at PayMe put in the same words (syncPayme). */
async function processBillingEvent(event: PayPalWebhookEvent): Promise<WebhookResult> {
  const db = getDb()
  const eventRef = db.collection('paypalEvents').doc(event.id)
  const existing = await eventRef.get()
  if (existing.exists && existing.data()?.processed === true) {
    return { ok: true, summary: 'already_processed' }
  }
  await eventRef.set(
    {
      eventId: event.id,
      eventType: event.event_type,
      receivedAt: new Date().toISOString(),
      processed: false,
      rawResource: event.resource ?? null,
    },
    { merge: true },
  )

  let result: WebhookResult
  try {
    switch (event.event_type) {
      case 'PAYMENT.SALE.COMPLETED':
        result = await handleSaleCompleted(event)
        break
      case 'BILLING.SUBSCRIPTION.CREATED':
        // SECURITY: do NOT mint a key here. CREATED fires the
        // moment we POST /v1/billing/subscriptions — BEFORE the
        // buyer has approved or paid. Treating it the same as
        // ACTIVATED let anyone who called create-subscription
        // receive a free key (the vulnerability the test
        // account exposed on 2026-05-21). Log + ignore;
        // ACTIVATED + SALE.COMPLETED handle the real activation.
        result = {
          ok: true,
          summary: `ignored CREATED (not paid yet) for ${(event.resource as { id?: string } | undefined)?.id || '?'}`,
        }
        break
      case 'BILLING.SUBSCRIPTION.ACTIVATED':
        result = await ensureKeyForSubscription(
          (event.resource as { id?: string } | undefined)?.id || '',
        )
        break
      case 'BILLING.SUBSCRIPTION.CANCELLED':
      case 'BILLING.SUBSCRIPTION.EXPIRED':
        result = await handleSubscriptionEnded(event)
        break
      case 'BILLING.SUBSCRIPTION.SUSPENDED':
        result = await handleSubscriptionSuspended(event)
        break
      case 'BILLING.SUBSCRIPTION.PAYMENT.FAILED':
        result = await handlePaymentFailed(event)
        break
      case 'PAYMENT.SALE.REFUNDED':
      case 'PAYMENT.SALE.REVERSED':
      case 'PAYMENT.CAPTURE.REFUNDED':
      case 'PAYMENT.CAPTURE.REVERSED':
        result = await handleMoneyReturned(event)
        break
      case 'CUSTOMER.DISPUTE.CREATED':
        console.error('[webhook] DISPUTE — manual review needed:', event.id)
        result = { ok: true, summary: `dispute logged for event ${event.id}` }
        break
      default:
        result = { ok: true, summary: `ignored event type ${event.event_type}` }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[webhook] processing failed for', event.id, message)
    result = { ok: false, summary: 'processing failed', error: message, retry: true }
  }
  // One alert per failing event, not one per delivery.
  const alreadyAlerted = !!(existing.data() as { alertedAt?: string } | undefined)?.alertedAt
  const alertFailure = !result.ok && !result.quiet && !alreadyAlerted

  await eventRef.set(
    {
      processed: result.ok,
      processedAt: new Date().toISOString(),
      summary: result.summary,
      error: result.error ?? null,
      ...(alertFailure ? { alertedAt: new Date().toISOString() } : {}),
    },
    { merge: true },
  )

  // ── Operational alerts to the owner's Telegram ──────────────────
  // One concise push per meaningful outcome. Awaited (not fire-and-
  // forget) so it isn't truncated when the serverless function returns.
  try {
    if (!result.ok) {
      if (alertFailure) {
        await sendTelegramAlert(
          `🔴 Webhook נכשל (${event.event_type})\n${result.error || result.summary}${result.retry ? '\nננסה שוב לבד.' : ''}\nאירוע: ${event.id}`,
        )
      }
    } else if (event.event_type === 'BILLING.SUBSCRIPTION.PAYMENT.FAILED') {
      await sendTelegramAlert(`⚠️ חיוב נכשל ללקוח\n${result.summary}`)
    } else if (event.event_type === 'CUSTOMER.DISPUTE.CREATED') {
      await sendTelegramAlert(
        `🚨 נפתחה מחלוקת (dispute) ב-PayPal · דורש טיפול ידני\nאירוע: ${event.id}`,
      )
    } else if (
      event.event_type === 'PAYMENT.SALE.COMPLETED' &&
      !/ignored|without/i.test(result.summary)
    ) {
      await sendTelegramAlert(`💰 תשלום התקבל\n${result.summary}`)
    } else if (
      event.event_type === 'BILLING.SUBSCRIPTION.ACTIVATED' &&
      !/ignored/i.test(result.summary)
    ) {
      await sendTelegramAlert(`🎉 מנוי חדש הופעל\n${result.summary}`)
    }
  } catch {
    /* alerts are best-effort — never fail the webhook over them */
  }
  return result
}

/** Runs `fn` while holding a short lock on a document, so two deliveries (or
 *  two paid checkouts of one key) never work on it at the same moment. The
 *  lock lapses by itself if the function dies. null = someone else holds it. */
async function withDocLock<T>(
  ref: FirebaseFirestore.DocumentReference,
  field: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  const got = await getDb().runTransaction(async (tx) => {
    const at = Date.parse(String((await tx.get(ref)).data()?.[field] || ''))
    if (Number.isFinite(at) && Date.now() - at < 90_000) return false
    tx.set(ref, { [field]: new Date().toISOString() }, { merge: true })
    return true
  })
  if (!got) return null
  try {
    return await fn()
  } finally {
    await ref.update({ [field]: null }).catch(() => {})
  }
}

async function handleSaleCompleted(event: PayPalWebhookEvent): Promise<WebhookResult> {
  const resource = event.resource as
    | {
        id: string
        amount: { total: string; currency: string }
        billing_agreement_id?: string
        /** PayPal's actual fee for THIS transaction — exact, not an
         *  estimate. Present on PAYMENT.SALE.COMPLETED. */
        transaction_fee?: { value?: string; currency?: string }
      }
    | undefined
  if (!resource?.billing_agreement_id) {
    return { ok: true, summary: 'sale without billing_agreement_id — ignored' }
  }
  const subscriptionId = resource.billing_agreement_id
  const receiptOf = {
    saleId: resource.id,
    subscriptionId,
    amount: parseFloat(resource.amount.total),
    currency: resource.amount.currency,
    description: receiptText(),
  }
  const db = getDb()
  let keys = await db
    .collection('productKeys')
    .where('subscriptionId', '==', subscriptionId)
    .limit(1)
    .get()
  // A plan change scheduled for the period end: the key still points at the
  // old subscription and carries the new one in scheduledChange. This first
  // charge of the new subscription is the moment it takes over.
  type ScheduledChange = {
    subscriptionId: string
    tier: TierS
    planDays: number
    planId: string
    price: number
    currency: string
  }
  let scheduled: ScheduledChange | null = null
  if (keys.empty) {
    const sched = await db
      .collection('productKeys')
      .where('scheduledChange.subscriptionId', '==', subscriptionId)
      .limit(1)
      .get()
    if (!sched.empty) {
      keys = sched
      scheduled = (sched.docs[0].data() as { scheduledChange: ScheduledChange })
        .scheduledChange
    }
  }
  if (keys.empty) {
    // PayPal's exact fee arrives only on this event — keep it for the
    // activation, which records this charge in the ledger.
    const pendingRef = db.collection('pendingSubscriptions').doc(subscriptionId)
    const createdAt = Date.parse(String((await pendingRef.get()).data()?.createdAt || ''))
    await pendingRef
      .set(
        {
          firstSaleFee: parseFloat(resource.transaction_fee?.value || '0') || 0,
          firstSaleAmount: parseFloat(resource.amount.total) || 0,
          firstSaleId: resource.id,
        },
        { merge: true },
      )
      .catch(() => {})
    // Not a checkout that's just finishing: someone is being charged and has
    // no key for it (deleted, or left behind by a plan change).
    if (!(Date.now() - createdAt < 4 * DAY_MS)) {
      await sendTelegramAlert(
        `🚨 חיוב על מנוי שאין לו מפתח: ${resource.amount.total} ${resource.amount.currency}\nמנוי: ${subscriptionId}\nצריך לבדוק אצל חברת הסליקה אם לעצור אותו ולהחזיר את הכסף.`,
      )
      return { ok: true, summary: `sale for ${subscriptionId} without a key — owner told` }
    }
    // The key isn't created yet (this SALE.COMPLETED arrived before
    // BILLING.SUBSCRIPTION.ACTIVATED). The charge STILL happened, so we
    // must issue a receipt here — otherwise the FIRST payment would
    // never get one. The webhook is deduped per event.id, so this fires
    // exactly once for this charge. We don't touch the key/period here
    // (ACTIVATED creates it).
    const { subscriber } = await paypalCall<{
      subscriber?: { email_address?: string; name?: { given_name?: string; surname?: string } }
    }>('GET', `/v1/billing/subscriptions/${subscriptionId}`).catch(() => ({ subscriber: undefined }))
    await deliverReceipt({
      ...receiptOf,
      email: subscriber?.email_address || '',
      name: [subscriber?.name?.given_name, subscriber?.name?.surname].filter(Boolean).join(' '),
    })
    return {
      ok: true,
      summary: `sale for ${subscriptionId} — key deferred; receipt handled`,
    }
  }
  const keyDoc = keys.docs[0]
  let key = keyDoc.data() as KeyDoc
  const paidAmount = parseFloat(resource.amount.total)
  const saleFee = parseFloat(resource.transaction_fee?.value || '0') || 0
  const buyer = {
    email: key.buyerEmail || key.redeemedByEmail || '',
    name: (key as { buyerName?: string }).buyerName || '',
  }

  // The charge the activation already counted (new key, renewal, prorated
  // upgrade) — PayPal may send its PAYMENT.SALE.COMPLETED after the
  // ACTIVATED event. Counting it again extended a brand-new subscription by
  // a second period (and an intro-priced first charge failed the amount
  // guard below with a false alarm). Matched by subscription, amount and
  // time — a real renewal is a whole cycle later — so a renewal is never
  // swallowed, even if PayPal never sends this event.
  const ac = (key as { activationCharge?: { subscriptionId?: string; amount?: number; at?: string; saleId?: string } | null })
    .activationCharge
  if (!scheduled && ac?.subscriptionId === subscriptionId && ac.saleId === resource.id) {
    return { ok: true, summary: `activation charge on ${keyDoc.id} already counted — delivered again, ignored` }
  }
  if (
    !scheduled &&
    ac &&
    ac.subscriptionId === subscriptionId &&
    !ac.saleId &&
    typeof ac.amount === 'number' &&
    Math.abs(paidAmount - ac.amount) <= 0.01 &&
    Date.now() - Date.parse(String(ac.at || '')) < 3 * DAY_MS
  ) {
    await keyDoc.ref.update({ 'activationCharge.saleId': resource.id, 'activationCharge.fee': saleFee })
    // ...and onto the ledger entry the activation wrote (same charge).
    for (const id of [`initial-${subscriptionId}`, `renew-${subscriptionId}`]) {
      const ref = db.collection('casualLedger').doc(id)
      if ((await ref.get()).exists) await ref.set({ fee: saleFee, saleId: resource.id }, { merge: true })
    }
    await deliverReceipt({ ...receiptOf, email: buyer.email, name: buyer.name })
    return {
      ok: true,
      summary: `activation charge ${paidAmount} on ${keyDoc.id} already counted — not extended again`,
    }
  }

  // Extend the key once per charge. In a transaction, and checked against the
  // key's own history: PayPal repeats events, sometimes at the same moment.
  const nowIso = new Date().toISOString()
  const applied = await db.runTransaction(async (tx) => {
    const fresh = (await tx.get(keyDoc.ref)).data() as
      | (KeyDoc & {
          scheduledChange?: ScheduledChange | null
          billingHistory?: Array<{ eventId?: string; saleId?: string; at?: string }>
        })
      | undefined
    const counted = fresh?.billingHistory?.find((h) => h.eventId === event.id || h.saleId === resource.id)
    if (counted) return { was: 'counted' as const, at: counted.at || nowIso, eventId: counted.eventId || event.id }
    const next = fresh?.scheduledChange?.subscriptionId === subscriptionId ? fresh.scheduledChange : null
    if (!fresh || (!next && fresh.subscriptionId !== subscriptionId)) {
      throw new Error(`key ${keyDoc.id} moved to another subscription while ${subscriptionId} was charged`)
    }
    // A scheduled plan takes over: switch the key, and extend it like any renewal.
    const switchFields = next
      ? {
          tier: next.tier,
          planDays: next.planDays,
          subscriptionPlanDays: next.planDays,
          subscriptionId,
          planId: next.planId,
          subscriptionPrice: next.price,
          subscriptionCurrency: next.currency,
          subscriptionStartedAt: nowIso,
          subscriptionCancelledAt: null,
          scheduledChange: null,
          planChangeAppliedAt: nowIso,
        }
      : {}
    const k = { ...fresh, ...switchFields } as unknown as KeyDoc
    if (typeof k.subscriptionPrice === 'number' && Math.abs(paidAmount - k.subscriptionPrice) > 0.01) {
      return { was: 'mismatch' as const, price: k.subscriptionPrice }
    }
    const days = k.planDays || 30
    // Calendar-aware extension — matches PayPal's same-day-next-month
    // billing rhythm. See addCalendarSubscriptionPeriod for the rationale.
    const newExpiresAt = addCalendarSubscriptionPeriod(
      new Date(Math.max(k.expiresAt ? new Date(k.expiresAt).getTime() : 0, Date.now())),
      days,
    )
    tx.update(keyDoc.ref, {
      ...switchFields,
      expiresAt: newExpiresAt.toISOString(),
      lastRenewalAt: nowIso,
      subscriptionStatus: 'active',
      reminder10dSentAt: null,
      reminder2dSentAt: null,
      // Clear payment-failure stamps — a successful charge means the
      // buyer either updated their card or the prior failure was a
      // transient blip that PayPal retried through. Without this
      // reset, paymentFailureCount would accumulate forever and the
      // admin panel's "at risk" filter would surface customers who
      // are actually fine.
      paymentFailedAt: null,
      paymentFailureCount: 0,
      billingHistory: FieldValue.arrayUnion({
        eventId: event.id,
        saleId: resource.id,
        amount: paidAmount,
        currency: resource.amount.currency,
        // Exact PayPal fee for this charge (0 if PayPal omitted it).
        fee: saleFee,
        at: nowIso,
      }),
    })
    return { was: 'extended' as const, key: k, days, newExpiresAt }
  })
  if (applied.was === 'mismatch') {
    return {
      ok: false,
      summary: `amount mismatch ${paidAmount} vs ${applied.price}`,
      error: `Refusing to extend key ${keyDoc.id} — paid amount doesn't match grandfathered price`,
    }
  }
  if (applied.was === 'extended') key = applied.key

  // Durable tax ledger — this recurring charge (mirrors the
  // billingHistory entry above, same event.id).
  await recordCasualCharge({
    id: applied.was === 'counted' ? applied.eventId : event.id,
    at: applied.was === 'counted' ? applied.at : nowIso,
    saleId: resource.id,
    email:
      key.buyerEmail ||
      (key as { redeemedByEmail?: string }).redeemedByEmail ||
      '',
    name: (key as { buyerName?: string }).buyerName || '',
    amount: paidAmount,
    currency: resource.amount.currency,
    fee: parseFloat(resource.transaction_fee?.value || '0') || 0,
    subscriptionId,
    kind: 'renewal',
    referredBy: (key as { referredBy?: string }).referredBy || null,
  })
  // (Also when it was counted before: a receipt is made once per charge.)
  const receiptUrl = await deliverReceipt({
    ...receiptOf,
    email: key.buyerEmail || key.redeemedByEmail || '',
    name: (key as { buyerName?: string }).buyerName || '',
    description: receiptText((key.planDays || 30) >= 360),
  })
  if (receiptUrl) {
    await keyDoc.ref.update({ lastReceiptUrl: receiptUrl, lastReceiptAt: new Date().toISOString() }).catch(() => undefined)
  }
  if (applied.was === 'counted') {
    return { ok: true, summary: `charge ${resource.id} on ${keyDoc.id} already counted — delivered again, ignored` }
  }
  const { days, newExpiresAt } = applied

  // Tell the customer their subscription just auto-renewed — the charge
  // went through and access was extended. This branch only runs for a
  // renewal (the first charge is handled in the "key deferred" branch
  // above, and the welcome email fires on activation), and the webhook
  // is deduped per event.id, so exactly one renewal email goes out per
  // charge. Fully best-effort: an email failure never affects the
  // renewal itself.
  try {
    const recipient = key.buyerEmail || key.redeemedByEmail || ''
    if (recipient) {
      await sendRenewalEmail({
        to: recipient,
        key: keyDoc.id,
        planDays: days,
        price: paidAmount,
        currency: resource.amount.currency,
        newExpiresAt,
        subscriptionId,
        tier: key.tier,
      })
    }
  } catch (err) {
    console.error('[webhook] renewal email failed for', keyDoc.id, err)
  }

  return {
    ok: true,
    summary: `extended ${keyDoc.id} by ${days}d → ${newExpiresAt.toISOString()}`,
  }
}

/** Stops a subscription. Already ended or unknown to PayPal is exactly the
 *  state we want. false = PayPal may still be charging for it. */
async function stopPaypalSub(subId: string, reason: string): Promise<boolean> {
  try {
    await paypalCall('POST', `/v1/billing/subscriptions/${encodeURIComponent(subId)}/cancel`, { reason })
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/SUBSCRIPTION_STATUS_INVALID|RESOURCE_NOT_FOUND|INVALID_RESOURCE_ID/.test(msg)) return true
    console.error(`[paypal] failed to stop subscription ${subId}:`, err)
    return false
  }
}

/** Stops the subscriptions a key left behind (`subsToCancel`, written together
 *  with the change that replaced them), so the buyer is never billed twice.
 *  One that PayPal didn't stop stays on the list: the webhook answers "retry"
 *  and the next delivery comes back here. */
async function stopReplacedSubs(
  ref: FirebaseFirestore.DocumentReference,
  reason: string,
  done: string,
): Promise<WebhookResult> {
  const list = ((await ref.get()).data() as { subsToCancel?: string[] } | undefined)?.subsToCancel || []
  const left: string[] = []
  for (const subId of list) {
    if (await stopPaypalSub(subId, reason)) await ref.update({ subsToCancel: FieldValue.arrayRemove(subId) })
    else left.push(subId)
  }
  return left.length
    ? {
        ok: false,
        retry: true,
        summary: `${done}; old subscription still billing: ${left.join(', ')}`,
        error: `הלקוח עבר למנוי חדש, אבל חברת הסליקה לא עצרה את המנוי הקודם והוא עלול להיות מחויב פעמיים.\nמנוי ישן: ${left.join(', ')}`,
      }
    : { ok: true, summary: done }
}

/** The subscriptions a key is (or will be) billed by. */
function billingSubsOf(k: {
  subscriptionId?: string | null
  subscriptionStatus?: string | null
  scheduledChange?: { subscriptionId?: string } | null
  subsToCancel?: string[] | null
}): string[] {
  const ended = k.subscriptionStatus === 'cancelled' || k.subscriptionStatus === 'expired'
  return [
    ...new Set([ended ? null : k.subscriptionId, k.scheduledChange?.subscriptionId, ...(k.subsToCancel || [])]),
  ].filter((x): x is string => typeof x === 'string' && x.length > 0)
}

/** Cancelling a key that waits for a scheduled plan change must stop the
 *  NEW subscription too — the old one is already cancelled, and the new one
 *  would otherwise make its first charge at the period end. false = PayPal
 *  didn't stop it, and nothing was changed. */
async function cancelScheduledChange(
  key: { scheduledChange?: { subscriptionId?: string } | null; subsToCancel?: string[] | null },
  ref: FirebaseFirestore.DocumentReference,
  reason: string,
): Promise<boolean> {
  const subs = [key.scheduledChange?.subscriptionId, ...(key.subsToCancel || [])].filter((x): x is string => !!x)
  if (!subs.length) return true
  for (const subId of subs) if (!(await stopPaypalSub(subId, reason))) return false
  await ref.update({ scheduledChange: null, subsToCancel: null }).catch(() => {})
  return true
}

/** Before an admin takes a key away from its holder: stop every subscription
 *  that pays for it, or the customer goes on paying for nothing. Returns the
 *  ones PayPal didn't stop — then the caller changes nothing. */
async function stopBillingOf(docs: FirebaseFirestore.DocumentSnapshot[], reason: string): Promise<string[]> {
  const failed: string[] = []
  for (const d of docs) {
    const subs = billingSubsOf((d.data() || {}) as KeyDoc)
    if (!subs.length) continue
    const left: string[] = []
    for (const subId of subs) if (!(await stopPaypalSub(subId, reason))) left.push(subId)
    failed.push(...left)
    if (left.length) continue
    await d.ref.update({
      subscriptionStatus: 'cancelled',
      subscriptionCancelledAt: new Date().toISOString(),
      subscriptionCancelReason: reason,
      scheduledChange: null,
      subsToCancel: null,
    })
  }
  return failed
}
const PAYING_ACCOUNT =
  'לחשבון הזה יש מנוי פעיל בתשלום. קודם צריך לעצור אותו, אחרת הלקוח ימשיך לשלם על מפתח שכבר לא מחובר אליו.'
const STILL_BILLING = 'חברת הסליקה לא עצרה את החיוב של הלקוח, ולכן לא שינינו כלום. נסו שוב בעוד רגע.'

/** The key a subscription bills — now, or once its scheduled change starts. */
async function findKeyBySubscription(
  subscriptionId: string,
): Promise<FirebaseFirestore.QueryDocumentSnapshot | null> {
  for (const field of ['subscriptionId', 'scheduledChange.subscriptionId']) {
    const snap = await getDb().collection('productKeys').where(field, '==', subscriptionId).limit(1).get()
    if (!snap.empty) return snap.docs[0]
  }
  return null
}

/** The paying key an account already has: checked with PayPal, so a stale
 *  "active" on our side never blocks a purchase. */
async function payingKeyOf(uid: string | null, email: string): Promise<string | null> {
  const col = getDb().collection('productKeys')
  const [held, bought] = await Promise.all([
    (uid ? col.where('redeemedBy', '==', uid) : col.where('redeemedByEmail', '==', email)).limit(50).get(),
    col.where('buyerEmail', '==', email).limit(50).get(),
  ])
  for (const d of [...held.docs, ...bought.docs]) {
    // Bought with this address and used by someone else (a gift) doesn't count.
    const k = d.data() as KeyDoc
    if (k.redeemedBy && (uid ? k.redeemedBy !== uid : (k.redeemedByEmail || '').toLowerCase() !== email)) continue
    for (const subId of billingSubsOf(d.data() as KeyDoc)) {
      const sub = await paypalCall<{ status?: string }>(
        'GET',
        `/v1/billing/subscriptions/${encodeURIComponent(subId)}`,
      ).catch(() => null)
      if (sub?.status === 'ACTIVE') return d.id
    }
  }
  return null
}

/** PAYMENT.*.REFUNDED / REVERSED — money that went back to the buyer. Our own
 *  refunds are already on the ledger (same refund id → nothing to do); this
 *  catches the ones made in PayPal's own site, and chargebacks. Access isn't
 *  touched: that stays the owner's decision. */
async function handleMoneyReturned(event: PayPalWebhookEvent): Promise<WebhookResult> {
  const r = event.resource as
    | {
        id?: string
        sale_id?: string
        billing_agreement_id?: string
        amount?: { total?: string; value?: string; currency?: string; currency_code?: string }
        links?: Array<{ rel?: string; href?: string }>
      }
    | undefined
  const amount = Math.abs(parseFloat(r?.amount?.total ?? r?.amount?.value ?? ''))
  if (!r?.id || !(amount > 0)) return { ok: true, summary: 'refund without an amount — ignored' }
  const currency = r.amount?.currency || r.amount?.currency_code || 'ILS'
  const db = getDb()
  const linked = r.links?.find((l) => l.rel === 'sale' || l.rel === 'up')?.href?.split('/').pop()
  const saleIds = [r.sale_id, linked, r.id].filter((x): x is string => !!x)
  let saleId: string | null = null
  let subscriptionId = r.billing_agreement_id || ''
  for (const x of saleIds) {
    const hit = await db.collection('casualLedger').where('saleId', '==', x).limit(1).get()
    if (hit.empty) continue
    saleId = x
    subscriptionId = subscriptionId || String(hit.docs[0].data().subscriptionId || '')
    break
  }
  const company = event.id.startsWith('PM-') ? 'פיימי' : 'פייפאל'
  const what = event.event_type.endsWith('REVERSED') ? `חיוב בוטל על ידי הבנק או ${company}` : `החזר שבוצע באתר של ${company}`
  if (!subscriptionId) {
    await sendTelegramAlert(`⚠️ ${what}: ${amount} ${currency}\nלא זוהה לאיזה מנוי הוא שייך. אם הוא של פריימליין, צריך לרשום אותו ידנית.\nעסקה: ${r.id}`)
    return { ok: true, summary: `refund ${r.id} matched no subscription` }
  }
  const keyDoc = await findKeyBySubscription(subscriptionId)
  const key = (keyDoc?.data() || {}) as KeyDoc & { cancelLockAt?: string }
  // Our own cancel/refund is running right now and will write this itself.
  if (Date.now() - Date.parse(String(key.cancelLockAt || '')) < 2 * 60 * 1000) {
    return { ok: false, retry: true, quiet: true, summary: 'our own refund is in progress' }
  }
  const isNew = await recordCasualRefund({
    subscriptionId,
    key,
    amount,
    refundId: r.id,
    saleId,
    dispute: event.event_type.endsWith('REVERSED'),
  })
  await runReceipt(r.id)
  if (isNew) {
    await sendTelegramAlert(
      `↩️ ${what}: ${amount} ${currency} · ${key.buyerEmail || key.redeemedByEmail || subscriptionId}\nההכנסות עודכנו. הגישה והמנוי לא השתנו; אם צריך לעצור אותם, זה מפאנל הניהול.`,
    )
  }
  return { ok: true, summary: `refund ${r.id} of ${amount} on ${subscriptionId} ${isNew ? 'recorded' : 'already recorded'}` }
}

/** One activation at a time per subscription: PayPal may deliver the same
 *  activation twice at once, and each would mint its own key. */
async function ensureKeyForSubscription(subscriptionId: string): Promise<WebhookResult> {
  if (!subscriptionId) return { ok: false, summary: 'no subscription id' }
  const busy: WebhookResult = { ok: false, retry: true, quiet: true, summary: `${subscriptionId} is being activated right now` }
  const ref = getDb().collection('pendingSubscriptions').doc(subscriptionId)
  const run = async (): Promise<WebhookResult> => {
    // Two paid checkouts of the same key (two open windows) take turns, so the
    // second one sees — and stops — the subscription the first one started.
    const keyId = (await ref.get()).data()?.renewKeyId
    const keyRef = typeof keyId === 'string' && keyId ? getDb().collection('productKeys').doc(keyId) : null
    if (!keyRef || !(await keyRef.get()).exists) return activateSubscription(subscriptionId)
    return (await withDocLock(keyRef, 'billingLockAt', () => activateSubscription(subscriptionId))) ?? busy
  }
  return (await withDocLock(ref, 'activationLockAt', run)) ?? busy
}

async function activateSubscription(subscriptionId: string): Promise<WebhookResult> {
  const db = getDb()
  const already = await findKeyBySubscription(subscriptionId)
  if (already) {
    // Delivered again. The key is written first, so finish whatever a crash or
    // an error left undone after it: the ledger entry, the old subscription.
    const k = already.data() as KeyDoc & {
      activationCharge?: { subscriptionId?: string; amount?: number; at?: string; fee?: number; saleId?: string } | null
      buyerName?: string
      referredBy?: string
    }
    const ac = k.activationCharge
    if (ac?.subscriptionId === subscriptionId && ac.amount) {
      const col = db.collection('casualLedger')
      const [initial, renewal] = await Promise.all([
        col.doc(`initial-${subscriptionId}`).get(),
        col.doc(`renew-${subscriptionId}`).get(),
      ])
      if (!initial.exists && !renewal.exists) {
        const isInitial = (k as { billingHistory?: Array<{ eventId?: string }> }).billingHistory?.some(
          (h) => h.eventId === `initial-${subscriptionId}`,
        )
        await recordCasualCharge({
          id: `${isInitial ? 'initial' : 'renew'}-${subscriptionId}`,
          at: ac.at || new Date().toISOString(),
          email: k.buyerEmail || k.redeemedByEmail || '',
          name: k.buyerName || '',
          amount: ac.amount,
          currency: k.subscriptionCurrency || 'ILS',
          fee: ac.fee,
          saleId: ac.saleId,
          subscriptionId,
          kind: isInitial ? 'initial' : 'renewal',
          referredBy: k.referredBy || null,
        })
      }
    }
    return stopReplacedSubs(already.ref, 'Replaced by a new subscription', `key already exists for ${subscriptionId}`)
  }
  // An old activation of a subscription that was replaced since: it must not
  // get a key of its own — only stop.
  const left = await db
    .collection('productKeys')
    .where('subsToCancel', 'array-contains', subscriptionId)
    .limit(1)
    .get()
  if (!left.empty) {
    return stopReplacedSubs(left.docs[0].ref, 'Replaced by a new subscription', `${subscriptionId} was already replaced`)
  }
  const sub = await paypalCall<{
    id: string
    plan_id: string
    status: string
    start_time?: string
    /** PayMe only: the end of the day of the next charge (paymeSchedule), and
     *  where the paid time itself ends (paidEndOf). */
    paid_until?: string
    paid_through?: string
    billing_info?: { last_payment?: { amount?: { value?: string } } }
    subscriber: {
      email_address: string
      name?: { given_name?: string; surname?: string }
    }
  }>('GET', `/v1/billing/subscriptions/${subscriptionId}`)
  // SECURITY belt-and-suspenders: only mint a key for genuinely
  // ACTIVE subscriptions. If a webhook for a different event ever
  // lands here with an un-paid subscription (CREATED, APPROVAL_
  // PENDING, APPROVED-not-yet-billed, etc.), refuse. The dispatch
  // above filters CREATED out, but this query against PayPal's
  // current state is the load-bearing check.
  if (sub.status !== 'ACTIVE') {
    return {
      ok: true,
      summary: `subscription ${subscriptionId} is ${sub.status} — not minting key`,
    }
  }
  const plan = await paypalCall<{
    id: string
    billing_cycles: Array<{
      tenure_type?: string
      sequence?: number
      frequency: { interval_unit: string; interval_count: number }
      pricing_scheme: {
        fixed_price: { value: string; currency_code: string }
      }
    }>
  }>('GET', `/v1/billing/plans/${sub.plan_id}`)
  const cycle = plan.billing_cycles[0]
  // The RECURRING cycle (tenure REGULAR) carries the price PayPal will
  // charge on every renewal. For an intro/"first period" plan that's the
  // 2nd cycle at full price; for a normal plan it IS cycle[0]. The key's
  // subscriptionPrice must be this recurring price so the renewal amount-
  // guard passes when PayPal bills full price after the intro period.
  const recurringCycle =
    plan.billing_cycles.find((c) => c.tenure_type === 'REGULAR') || cycle
  const planDays = cycle.frequency.interval_unit === 'YEAR' ? 365 : 30
  // Price CHARGED NOW (the initial activation) = the first cycle's price
  // (intro price for a "first" coupon). Seeds billingHistory truthfully.
  const initialChargePrice = parseFloat(cycle.pricing_scheme.fixed_price.value)
  // Price that RECURS (drives subscriptionPrice + the renewal guard).
  const planPrice = parseFloat(
    recurringCycle.pricing_scheme.fixed_price.value,
  )
  const planCurrency = cycle.pricing_scheme.fixed_price.currency_code
  const buyerEmail = sub.subscriber.email_address
  // Full name for the casual-transaction ledger / receipts (PayPal
  // returns the payer's name on the subscription). Best-effort.
  const buyerName = [
    sub.subscriber.name?.given_name,
    sub.subscriber.name?.surname,
  ]
    .filter(Boolean)
    .join(' ')
    .trim()
  const key = generateKeyString()
  // Calendar-aware initial expiry — first cycle ends on the same
  // calendar day next month/year, matching PayPal's next-charge
  // date. Using literal planDays (30/365) would put us 1 day off
  // in 31-day months, leaving the buyer expired while PayPal still
  // hasn't billed them again.
  const initialExpiresAt = sub.paid_until ? new Date(sub.paid_until) : addCalendarSubscriptionPeriod(new Date(), planDays)

  // Read the pendingSubscriptions context for this subscription (a failed
  // read throws, and PayPal delivers again: guessing here would turn a paid
  // plan change into a separate new key) — linkToUid (auto-redeem hint) and renewKeyId (extend-existing
  // -key hint). Guests have neither; signed-in buyers from
  // /account have linkToUid; renewals (email link OR /account
  // "renew" button) have renewKeyId AND linkToUid.
  let linkToUid: string | null = null
  let renewKeyId: string | null = null
  let pendingCoupon: { code: string; pct: number } | null = null
  // Which subscription TIER this purchase is for — stamped on the key so
  // entitlement resolves to the right level. Defaults to 'pro' (the only tier
  // that existed before the migration + the legacy checkout path).
  let pendingTier: TierS = 'pro'
  // How checkout said to apply this to the key (CheckoutQuote.change) and
  // the prorated difference it charged as a setup fee.
  let pendingChange: string | null = null
  let pendingSetupFee = 0
  let pendingPricedUntil = 0
  // PayPal's fee for the first charge, when its sale event came first.
  let pendingFirstSaleFee = 0
  let pendingFirstSaleAmount = 0
  let pendingFirstSaleId: string | null = null
  {
    const pendingDoc = await db
      .collection('pendingSubscriptions')
      .doc(subscriptionId)
      .get()
    if (pendingDoc.exists) {
      const data = pendingDoc.data() as {
        linkToUid?: string | null
        renewKeyId?: string | null
        couponCode?: string | null
        couponPct?: number | null
        tier?: string | null
        change?: string | null
        setupFee?: number | null
        pricedUntil?: string | null
        firstSaleFee?: number | null
        firstSaleAmount?: number | null
        firstSaleId?: string | null
      }
      pendingFirstSaleAmount = Number(data.firstSaleAmount) || 0
      pendingPricedUntil = Date.parse(data.pricedUntil || '') || 0
      pendingFirstSaleId = data.firstSaleId || null
      if (typeof data.linkToUid === 'string' && data.linkToUid) {
        linkToUid = data.linkToUid
      }
      if (typeof data.renewKeyId === 'string' && data.renewKeyId) {
        renewKeyId = data.renewKeyId
      }
      if (typeof data.couponCode === 'string' && data.couponCode) {
        pendingCoupon = {
          code: data.couponCode,
          pct: Number(data.couponPct) || 0,
        }
      }
      const t = normTier(data.tier)
      if (t !== 'free') pendingTier = t // a subscription is never "free"
      if (typeof data.change === 'string') pendingChange = data.change
      if (typeof data.setupFee === 'number' && data.setupFee > 0) pendingSetupFee = data.setupFee
      if (typeof data.firstSaleFee === 'number' && data.firstSaleFee > 0) pendingFirstSaleFee = data.firstSaleFee
    }
  }

  // Coupon consumption — the activation is PayPal-confirmed at this
  // point, so this is the moment one "use" is burned. Idempotent per
  // (coupon, email): a webhook redelivery won't double-count.
  if (pendingCoupon && !renewKeyId && buyerEmail) {
    try {
      await consumeCoupon(
        pendingCoupon.code,
        buyerEmail.trim().toLowerCase(),
        subscriptionId,
      )
    } catch (err) {
      console.warn('[webhook] coupon consume failed:', err)
    }
  }

  // ── RENEWAL BRANCH: extend the existing key in-place ──
  //
  // The renewToken pointed at this key. Don't create a new one —
  // bump its expiresAt forward by planDays (anchored to the LATER
  // of "now" and the key's current expiresAt so an early renewal
  // adds to the remaining time instead of throwing it away), swap
  // in the new subscriptionId, append to billingHistory if present,
  // and clear any reminder-sent stamps so the next cron cycle
  // works fresh.
  if (renewKeyId) {
    const existingRef = db.collection('productKeys').doc(renewKeyId)
    const existingSnap = await existingRef.get()
    if (!existingSnap.exists) {
      // The key vanished between the renewToken being minted and
      // the payment landing. Fall through to "create new key"
      // (logged for forensics).
      console.warn(
        `[webhook/sale-completed] renewKeyId ${renewKeyId} not found, falling back to create-new`,
      )
      renewKeyId = null
    } else {
      const existing = existingSnap.data() as {
        expiresAt?: string
        paidThrough?: string | null
        paidThroughOf?: string | null
        subscriptionPrice?: number
        subscriptionId?: string
        subscriptionPlanDays?: number
        scheduledChange?: { subscriptionId?: string } | null
        planDays?: number
        tier?: string
        buyerEmail?: string
        buyerName?: string
        redeemedByEmail?: string
        billingHistory?: Array<{
          at: string
          amount: number
          currency: string
          eventId?: string
        }>
      }
      // Plan-switch detection: if the existing key was bound to a
      // DIFFERENT subscription, this is either a regular renewal
      // (same plan, new sub created by the renew flow because the
      // old one was cancelled/expired) or a PLAN SWITCH (monthly
      // ↔ yearly). We distinguish by comparing planDays. Both
      // paths still extend the same key in-place; only the email
      // and the old-sub-cancellation behaviour differ.
      const previousSubId = existing.subscriptionId || null
      const previousPlanDays =
        existing.planDays || existing.subscriptionPlanDays || 0
      // A TIER change (e.g. Basic→Pro) also counts as a switch — the old
      // subscription must be cancelled so the buyer isn't billed twice, and
      // the key's tier updated. Same-interval upgrades have equal planDays,
      // so detect the tier change explicitly too.
      const isTierChange = pendingTier !== normTier(existing.tier)
      const isPlanSwitch =
        (previousPlanDays > 0 && previousPlanDays !== planDays) || isTierChange

      const currentExpMs = existing.expiresAt
        ? Date.parse(existing.expiresAt)
        : 0
      // Everything that billed (or was about to bill) this key until now stops,
      // including a change that was planned for the period end.
      const replacedSubs = [...new Set([previousSubId, existing.scheduledChange?.subscriptionId])].filter(
        (x): x is string => !!x && x !== subscriptionId,
      )
      const toCancel = replacedSubs.length ? { subsToCancel: FieldValue.arrayUnion(...replacedSubs) } : {}

      // SCHEDULED change (an interval change on an upgrade, or a downgrade):
      // the paid period is used up first, on the current tier. Approval
      // charges nothing — the new subscription's first charge is at its
      // start_time — so the key only records what's coming; the first
      // PAYMENT.SALE.COMPLETED of the new subscription applies it. The old
      // subscription is cancelled now, after the buyer approved the new one,
      // so it doesn't bill again at the period end.
      if (
        pendingChange === 'scheduled' &&
        sub.start_time &&
        Date.parse(sub.start_time) > Date.now() + 60_000
      ) {
        const replaced = previousSubId && previousSubId !== subscriptionId ? previousSubId : null
        await existingRef.update({
          scheduledChange: {
            subscriptionId,
            tier: pendingTier,
            planDays,
            planId: sub.plan_id,
            price: planPrice,
            currency: planCurrency,
            startAt: sub.start_time,
            at: new Date().toISOString(),
          },
          // The new plan's first charge may fall a little after the paid
          // period ends (PayMe): access runs until it.
          ...(sub.paid_until && Date.parse(sub.paid_until) > currentExpMs
            ? { expiresAt: sub.paid_until, paidThrough: paidEndOf(existing), paidThroughOf: sub.paid_until }
            : {}),
          ...(replaced ? { planChangeCancelledSubId: replaced } : {}),
          ...toCancel,
        })
        return stopReplacedSubs(
          existingRef,
          `Plan change to ${pendingTier} ${planDays === 30 ? 'monthly' : 'yearly'} at period end`,
          `scheduled key ${renewKeyId} → ${pendingTier} ${planDays === 30 ? 'monthly' : 'yearly'} from ${sub.start_time} (subscription ${subscriptionId})`,
        )
      }

      // PRORATED upgrade: the setup fee paid the difference for the time
      // left, so the higher tier starts now and the expiry stays — the new
      // subscription's first full charge is at that expiry (its start_time).
      // Never hand out the higher tier unless the fee was actually paid.
      const prorated = pendingChange === 'prorated'
      if (prorated && pendingSetupFee > 0) {
        const paid = Math.max(
          parseFloat(sub.billing_info?.last_payment?.amount?.value || '0'),
          pendingFirstSaleAmount,
        )
        if (!(paid >= pendingSetupFee - 0.01)) {
          return {
            ok: false,
            retry: true, // PayPal may show the payment a moment later
            summary: `prorated upgrade of ${renewKeyId}: setup fee not paid`,
            error: `setup fee ${pendingSetupFee} not seen on ${subscriptionId} (last payment ${paid}) — key not upgraded`,
          }
        }
      }
      // Otherwise calendar-aware extension anchored at MAX(current, now), so
      // an early renewal keeps the remaining days.
      let newExpiresAt = sub.paid_until
        ? new Date(Math.max(Date.parse(sub.paid_until), currentExpMs))
        : prorated && currentExpMs > Date.now()
          ? new Date(currentExpMs)
          : addCalendarSubscriptionPeriod(new Date(Math.max(currentExpMs, Date.now())), planDays)
      let paidThroughMs = sub.paid_through ? Math.max(Date.parse(sub.paid_through), 0) : 0
      // Time added to the key after the upgrade was priced (it was approved
      // later) was paid at the lower tier's price, and the difference paid now
      // doesn't cover it. It's worth fewer days of the higher tier.
      const paidEndMs = Date.parse(paidEndOf(existing) || '') || 0
      if (prorated && pendingPricedUntil && paidEndMs > pendingPricedUntil + 3_600_000) {
        const oldDaily = (Number(existing.subscriptionPrice) || 0) / (previousPlanDays || 30)
        const worth = oldDaily > 0 ? Math.min(1, oldDaily / (planPrice / planDays)) : 1
        paidThroughMs = Math.max(pendingPricedUntil, Date.now()) + (paidEndMs - Math.max(pendingPricedUntil, Date.now())) * worth
        newExpiresAt = new Date(Math.max(paidThroughMs, Date.parse(sub.paid_until || '') || 0))
        await sendTelegramAlert(
          `ℹ️ שדרוג אושר אחרי שנוסף זמן למנוי: ${buyerEmail}\nהזמן שנוסף הומר לפי המחיר של המסלול החדש. בתוקף עד ${newExpiresAt.toISOString().slice(0, 10)}.\nמנוי: ${subscriptionId}`,
        )
      }
      // What PayPal charged on approval.
      const chargeNow = prorated ? pendingSetupFee : initialChargePrice
      // A renewal via the renew/switch flow always mints a NEW
      // subscriptionId, so `renew-<subId>` is unique per renewal charge
      // — a stable id for both billingHistory dedup and the durable
      // ledger below.
      const renewChargeAt = new Date().toISOString()
      const renewChargeId = `renew-${subscriptionId}`
      // What PayPal charged NOW — for a prorated upgrade that's the
      // difference, not the recurring price (which starts at the expiry).
      const billingHistory =
        chargeNow > 0
          ? {
              billingHistory: FieldValue.arrayUnion({
                at: renewChargeAt,
                amount: chargeNow,
                currency: planCurrency,
                eventId: renewChargeId,
              }),
            }
          : {}

      // ── ORDER MATTERS: update key BEFORE cancelling old sub ──
      //
      // The cancel triggers PayPal to fire a CANCELLED webhook for
      // the previous subscriptionId. handleSubscriptionEnded looks
      // up the key by subscriptionId — and as long as we've already
      // overwritten it with the NEW one, the lookup returns empty
      // and the handler ignores the event (good — we don't want to
      // mark this key as 'cancelled' or send a cancellation email
      // for a sub the buyer didn't choose to cancel).
      //
      // If we cancelled FIRST, the CANCELLED webhook could race in
      // before this update lands and the buyer would receive an
      // unwanted "your subscription was cancelled" email even
      // though they actually just switched plans. Update-first
      // closes that window because by the time PayPal can deliver
      // the cancellation webhook (~hundreds of ms minimum), the
      // key has already been moved off the old subscriptionId.
      await existingRef.update({
        expiresAt: newExpiresAt.toISOString(),
        ...(paidThroughMs > 0 && paidThroughMs < newExpiresAt.getTime()
          ? { paidThrough: new Date(paidThroughMs).toISOString(), paidThroughOf: newExpiresAt.toISOString() }
          : { paidThrough: null, paidThroughOf: null }),
        // Tier change (upgrade/downgrade) applies to the SAME key.
        tier: pendingTier,
        subscriptionId,
        planId: sub.plan_id,
        subscriptionPrice: planPrice,
        subscriptionCurrency: planCurrency,
        subscriptionPlanDays: planDays,
        planDays,
        subscriptionStatus: 'active',
        subscriptionStartedAt: new Date().toISOString(),
        subscriptionCancelledAt: null,
        // Reset payment-failure stamps. If the buyer was being
        // dunned on the old sub for a card decline, a fresh paid
        // subscription wipes the slate.
        paymentFailedAt: null,
        paymentFailureCount: 0,
        ...billingHistory,
        ...toCancel,
        // The charge counted here — so its PAYMENT.SALE.COMPLETED, if PayPal
        // sends one, isn't counted (and the key extended) a second time.
        activationCharge:
          chargeNow > 0
            ? {
                subscriptionId,
                amount: chargeNow,
                at: renewChargeAt,
                fee: pendingFirstSaleFee,
                ...(pendingFirstSaleId ? { saleId: pendingFirstSaleId } : {}),
              }
            : null,
        scheduledChange: null,
        buyerName: buyerName || existing.buyerName || '',
        // Clear reminder stamps so the next cycle's cron emails
        // fire fresh.
        reminder10dSentAt: null,
        reminder2dSentAt: null,
        reminderSentAt: null,
      })

      // Re-attach the key to the account that just paid for it. The renewal
      // extended the key but never touched who holds it, so a key an admin
      // had released — or one bought and never redeemed — came out of a
      // successful payment still detached: charged, and no access.
      // linkToUid is verified upstream (session or renew-token owner). Only a
      // DETACHED key is attached: one already held by this account needs
      // nothing, and one held by a different account is never taken.
      const holder = (existing as { redeemedBy?: string | null }).redeemedBy || null
      if (linkToUid && !holder) {
        const relinkAt = new Date().toISOString()
        try {
          // Account-lock, as a first purchase does: this key becomes the
          // account's primary; any other key it holds steps aside, kept for
          // audit via replacedAt / replacedByKey.
          const others = await db
            .collection('productKeys')
            .where('redeemedBy', '==', linkToUid)
            .get()
          for (const d of others.docs) {
            if (d.id === renewKeyId) continue
            // That key's own subscription must not go on billing a key nobody holds.
            const subs = billingSubsOf(d.data() as KeyDoc).filter((x) => x !== subscriptionId)
            if (subs.length) await existingRef.update({ subsToCancel: FieldValue.arrayUnion(...subs) })
            await d.ref
              .update({
                redeemedBy: null,
                redeemedByEmail: null,
                replacedAt: relinkAt,
                replacedByKey: renewKeyId,
              })
              .catch((err) =>
                console.warn(`[webhook/renew] failed to unlink prior key ${d.id}:`, err),
              )
          }
          await existingRef.update({
            redeemedBy: linkToUid,
            redeemedByEmail:
              buyerEmail || existing.redeemedByEmail || existing.buyerEmail || null,
            // Keep the ORIGINAL redemption date when there is one.
            redeemedAt:
              (existing as { redeemedAt?: string | null }).redeemedAt || relinkAt,
            releasedAt: null,
            releasedByAdmin: null,
            releasedFromUid: null,
            releasedFromEmail: null,
            releaseReason: null,
            relinkedByRenewalAt: relinkAt,
          })
        } catch (err) {
          console.error(
            `[webhook/renew] re-link of ${renewKeyId} to ${linkToUid} failed:`,
            err,
          )
        }
      }

      // Durable tax ledger — this renewal charge (mirrors the
      // billingHistory push above, same `renew-<subId>` id).
      if (chargeNow > 0) await recordCasualCharge({
        id: renewChargeId,
        at: renewChargeAt,
        email: buyerEmail || existing.buyerEmail || existing.redeemedByEmail || '',
        name: buyerName || existing.buyerName || '',
        amount: chargeNow,
        currency: planCurrency,
        fee: pendingFirstSaleFee,
        saleId: pendingFirstSaleId,
        subscriptionId,
        kind: 'renewal',
        referredBy: (existing as { referredBy?: string }).referredBy || null,
      })

      // ── Cancel the OLD PayPal subscription, if any ──
      //
      // When a buyer upgrades/downgrades via the in-account
      // "שינוי תוכנית" flow (or re-subscribes while their old
      // sub is somehow still active), the old PayPal subscription
      // would otherwise keep billing them. Without this guard the
      // buyer is double-charged until they manually cancel inside
      // PayPal — bad UX and an unambiguous bug.
      //
      // The ids were written to the key (`subsToCancel`) together with the
      // change itself, so one PayPal doesn't stop now is tried again on the
      // next delivery instead of being forgotten.
      const stopped = await stopReplacedSubs(
        existingRef,
        isPlanSwitch
          ? `Replaced by plan switch to ${planDays === 30 ? 'monthly' : 'yearly'}`
          : 'Replaced by new subscription via renewal',
        isPlanSwitch
          ? `switched plan for key ${renewKeyId} (${previousPlanDays}d→${planDays}d) via subscription ${subscriptionId} until ${newExpiresAt.toISOString()}`
          : `renewed key ${renewKeyId} via subscription ${subscriptionId} until ${newExpiresAt.toISOString()}`,
      )
      try {
        if (isPlanSwitch) {
          // Plan-switch path — dedicated email explaining the
          // transition (old → new plan, days carried forward,
          // next charge date) so the buyer doesn't think we
          // double-charged them.
          await sendPlanSwitchEmail({
            to: buyerEmail,
            key: renewKeyId,
            oldPlanDays: previousPlanDays,
            newPlanDays: planDays,
            previousExpiresAt: existing.expiresAt
              ? new Date(existing.expiresAt)
              : null,
            newExpiresAt,
            price: planPrice,
            currency: planCurrency,
            subscriptionId,
          })
        } else {
          await sendSubscriptionWelcomeEmail({
            to: buyerEmail,
            key: renewKeyId,
            planLabel: planDays === 30 ? 'חודש' : 'שנה',
            tier: pendingTier,
            price: planPrice,
            currency: planCurrency,
            nextBillingAt: newExpiresAt,
            subscriptionId,
          })
        }
      } catch (err) {
        console.error('[webhook] renewal email failed for', renewKeyId, err)
      }
      return stopped
    }
  }

  // Referral attribution: copy the buyer's account-level referredBy
  // onto the key so the partner revenue report can sum payments by
  // partner. Resolve the buyer's uid from the auto-redeem hint, or by
  // their email (download-gating means referred buyers have an
  // account). Best-effort — never blocks key creation.
  let keyReferredBy: string | null = null
  try {
    let buyerUid: string | null = linkToUid
    if (!buyerUid && buyerEmail) {
      try {
        const { getAuth } = await import('firebase-admin/auth')
        const rec = await getAuth(getFirebase()).getUserByEmail(buyerEmail)
        buyerUid = rec.uid
      } catch {
        /* no account for this email (guest) — leave unattributed */
      }
    }
    if (buyerUid) {
      const uSnap = await db.collection('users').doc(buyerUid).get()
      const rb = (uSnap.data() as { referredBy?: string } | undefined)
        ?.referredBy
      if (rb) keyReferredBy = rb
    }
  } catch (err) {
    console.warn('[webhook/sale-completed] referral lookup failed:', err)
  }

  const baseKeyDoc = {
    key,
    tier: pendingTier,
    expiresAt: initialExpiresAt.toISOString(),
    ...(sub.paid_through ? { paidThrough: sub.paid_through, paidThroughOf: initialExpiresAt.toISOString() } : {}),
    createdAt: new Date().toISOString(),
    createdBy: `${isPaymeSub(subscriptionId) ? 'payme' : 'paypal'}-subscription-${pendingTier}-${planDays === 30 ? 'monthly' : 'yearly'}`,
    buyerEmail,
    buyerName,
    ...(keyReferredBy ? { referredBy: keyReferredBy } : {}),
    subscriptionId,
    planId: sub.plan_id,
    subscriptionPrice: planPrice,
    subscriptionCurrency: planCurrency,
    subscriptionPlanDays: planDays,
    planDays,
    subscriptionStatus: 'active',
    subscriptionStartedAt: new Date().toISOString(),
    ...(pendingCoupon
      ? {
          couponCode: pendingCoupon.code,
          couponPct: pendingCoupon.pct,
          // An intro (two-cycle) plan = a "first period" coupon; otherwise
          // forever — and a forever coupon carries over to plan changes.
          couponDuration: initialChargePrice < planPrice ? 'first' : 'forever',
        }
      : {}),
    // Seed billingHistory with the initial activation payment.
    // PayPal V1 Subscriptions does NOT fire PAYMENT.SALE.COMPLETED
    // for the initial activation charge (only for recurring charges
    // in subsequent cycles), so handleSaleCompleted never runs for
    // this first payment. Without this seed, the annual billing
    // report (sec. 13ב(ב1)) would be short by exactly one charge
    // per subscription. The synthetic `initial-<subId>` eventId is
    // chosen so it can never collide with a real PayPal webhook id
    // (which always start with `WH-`), making this entry safely
    // distinguishable in audits.
    billingHistory: [{
      eventId: `initial-${subscriptionId}`,
      amount: initialChargePrice,
      currency: planCurrency,
      at: new Date().toISOString(),
    }],
    // The charge counted here — so its PAYMENT.SALE.COMPLETED, if PayPal
    // sends one after this activation, doesn't extend the key again.
    activationCharge: {
      subscriptionId,
      amount: initialChargePrice,
      at: new Date().toISOString(),
      fee: pendingFirstSaleFee,
      ...(pendingFirstSaleId ? { saleId: pendingFirstSaleId } : {}),
    },
  }
  // Checkout refuses a second subscription for a paying account; if one got
  // through anyway, the key it replaces stops billing.
  const subsToCancel: string[] = []

  if (linkToUid) {
    // Account-lock: find any other keys this uid has redeemed and
    // null out their redemption pointer. The doc is kept for audit
    // (replacedAt + replacedByKey).
    const priorKeys = await db
      .collection('productKeys')
      .where('redeemedBy', '==', linkToUid)
      .get()
    const replacedAt = new Date().toISOString()
    const replacedPriorKeys: string[] = []
    for (const d of priorKeys.docs) {
      if (d.id === key) continue
      replacedPriorKeys.push(d.id)
      subsToCancel.push(...billingSubsOf(d.data() as KeyDoc).filter((x) => x !== subscriptionId))
      try {
        await d.ref.update({
          redeemedBy: null,
          redeemedByEmail: null,
          replacedAt,
          replacedByKey: key,
        })
      } catch (err) {
        console.warn(
          `[webhook/sale-completed] failed to unlink prior key ${d.id}:`,
          err,
        )
      }
    }
    await db.collection('productKeys').doc(key).set({
      ...baseKeyDoc,
      redeemedBy: linkToUid,
      redeemedByEmail: buyerEmail,
      redeemedAt: new Date().toISOString(),
      autoRedeemedFromWebhook: true,
      replacedPriorKeys,
      ...(subsToCancel.length ? { subsToCancel } : {}),
    })
  } else {
    await db.collection('productKeys').doc(key).set({
      ...baseKeyDoc,
      redeemedBy: null,
      redeemedByEmail: null,
      redeemedAt: null,
    })
  }
  // Durable tax ledger — the initial activation charge. Mirrors the
  // billingHistory seed above (same `initial-<subId>` id), but in a
  // standalone collection that survives key deletion so past-month
  // עסקת אקראי reports are always reproducible.
  await recordCasualCharge({
    id: `initial-${subscriptionId}`,
    at: baseKeyDoc.billingHistory[0].at,
    email: buyerEmail,
    name: buyerName,
    amount: initialChargePrice, // what was charged now (intro price for a "first" coupon)
    currency: planCurrency,
    fee: pendingFirstSaleFee,
    saleId: pendingFirstSaleId,
    subscriptionId,
    kind: 'initial',
    referredBy: keyReferredBy || null,
  })
  // Welcome email — always sent, even when the key was auto-
  // redeemed in the linkToUid branch above. Backup safety net so
  // the buyer has the key value in their inbox if anything goes
  // wrong with the auto-bind (or if they want to add the same
  // license to a second machine some day).
  try {
    await sendSubscriptionWelcomeEmail({
      to: buyerEmail,
      key,
      planLabel: planDays === 30 ? 'חודש' : 'שנה',
      tier: pendingTier,
      price: planPrice, // recurring
      firstChargePrice: initialChargePrice, // what was billed now
      coupon: pendingCoupon
        ? {
            code: pendingCoupon.code,
            pct: pendingCoupon.pct,
            // A two-cycle (intro) plan means it was a "first period" coupon;
            // otherwise the discount is forever.
            duration:
              initialChargePrice < planPrice ? 'first' : 'forever',
          }
        : null,
      currency: planCurrency,
      nextBillingAt: initialExpiresAt,
      subscriptionId,
    })
  } catch (err) {
    console.error('[webhook] welcome email failed for', key, err)
  }
  // Pro-activation email — only when the key was actually bound
  // to an account (linkToUid path). Guest purchases don't fire it
  // here; the manual redemption in /api/keys/redeem will send it
  // when the user pastes the key inside the app.
  if (linkToUid) {
    try {
      await sendProActivatedEmail({
        to: buyerEmail,
        key,
        validUntil: initialExpiresAt,
        tier: pendingTier,
      })
    } catch (err) {
      console.error('[webhook] pro-activated email failed for', key, err)
    }
  }
  return stopReplacedSubs(
    db.collection('productKeys').doc(key),
    'Replaced by a new subscription',
    `created key ${key} for subscription ${subscriptionId}`,
  )
}

async function handleSubscriptionEnded(
  event: PayPalWebhookEvent,
): Promise<{ ok: boolean; summary: string; error?: string }> {
  const resource = event.resource as { id: string } | undefined
  if (!resource?.id) return { ok: false, summary: 'no subscription id' }
  const db = getDb()
  const keys = await db
    .collection('productKeys')
    .where('subscriptionId', '==', resource.id)
    .limit(1)
    .get()
  if (keys.empty) {
    // A subscription scheduled to take over at the period end, cancelled
    // before it started: the change is off, and nothing renews the key.
    const sched = await db
      .collection('productKeys')
      .where('scheduledChange.subscriptionId', '==', resource.id)
      .limit(1)
      .get()
    if (!sched.empty) {
      await sched.docs[0].ref.update({
        scheduledChange: null,
        subscriptionStatus: 'cancelled',
        subscriptionCancelledAt: new Date().toISOString(),
      })
      return { ok: true, summary: `scheduled plan change on ${sched.docs[0].id} dropped (${resource.id} ended)` }
    }
    return { ok: true, summary: `no key for ${resource.id} — ignored` }
  }
  const keyDocSnap = keys.docs[0]
  const keyData = keyDocSnap.data() as KeyDoc
  // A plan change cancels the old subscription itself — the key stays
  // active until the new plan takes over.
  if (
    (keyData as { planChangeCancelledSubId?: string }).planChangeCancelledSubId === resource.id &&
    (keyData as { scheduledChange?: unknown }).scheduledChange
  ) {
    return { ok: true, summary: `old subscription ${resource.id} of ${keyDocSnap.id} ended for a scheduled plan change` }
  }
  await keyDocSnap.ref.update({
    subscriptionStatus:
      event.event_type === 'BILLING.SUBSCRIPTION.EXPIRED'
        ? 'expired'
        : 'cancelled',
    subscriptionCancelledAt: new Date().toISOString(),
  })

  // Confirmation email ONLY for genuine PayPal-direct cancellations
  // — EXPIRED means the subscription's natural end-of-life (e.g. a
  // one-year sub completed its term), where we either already sent
  // expiry reminders or the user explicitly chose not to renew.
  // CANCELLED is the "user pulled the plug from inside PayPal
  // directly" path; they didn't see our /account UI fire, so we owe
  // them an acknowledgement just like the in-account cancel flow.
  //
  // Dedup guard: when the cancellation came through OUR /account UI,
  // handleCancel has already marked the key as `cancelled` AND sent
  // the email synchronously, then PayPal fires this webhook a few
  // seconds later. Without this guard, the buyer receives the same
  // legal-acknowledgement email twice (once from handleCancel, once
  // from here). We read keyData BEFORE the status update above is
  // visible to subsequent reads — so if status was already
  // `cancelled` at the time of this snapshot, the in-account path
  // already handled the email and we must NOT re-send.
  // Our own cancel flow holds cancelLockAt while it cancels and refunds; a
  // webhook that lands inside that window belongs to it, not to PayPal-direct.
  const lockAt = Date.parse(String((keyData as { cancelLockAt?: string }).cancelLockAt || ''))
  const ourFlowInProgress = Number.isFinite(lockAt) && Date.now() - lockAt < 2 * 60 * 1000
  // A scheduled downgrade cancels the old subscription itself — that's a
  // plan change, not the customer leaving.
  const plannedPlanChange =
    (keyData as { planChangeCancelledSubId?: string }).planChangeCancelledSubId === resource.id
  if (
    event.event_type === 'BILLING.SUBSCRIPTION.CANCELLED' &&
    keyData.subscriptionStatus !== 'cancelled' &&
    !ourFlowInProgress &&
    !plannedPlanChange
  ) {
    // Cancelled inside PayPal: the prorated refund the account page would
    // have issued is still owed. Webhooks retry, so no money moves here — the
    // admin gets the computed amount and refunds it by hand.
    let owed: CancelTerms | null = null
    try {
      const { terms } = await computeCancelTerms(
        keyData as KeyDoc & { billingHistory?: unknown[] },
        resource.id,
      )
      if (terms.mode === 'refund' || terms.mode === 'manual') owed = terms
    } catch (err) {
      console.warn('[webhook] cancel terms failed:', err)
    }
    if (owed) {
      await keyDocSnap.ref.update({ refundPending: { at: new Date().toISOString(), terms: owed } })
      const who = keyData.buyerEmail || keyData.redeemedByEmail || resource.id
      void sendTelegramAlert(
        `⚠️ בוטל ישירות ב${isPaymeSub(resource.id) ? 'פיימי' : 'פייפאל'} — מגיע החזר: ${who} · ${tierLabelS(owed.tier)} ${owed.plan === 'yearly' ? 'שנתי' : 'חודשי'} · ${owed.mode === 'refund' ? `להחזיר ₪${owed.refund}` : 'חיוב לא סטנדרטי, לחשב ידנית'}. להחזיר מפאנל הניהול.`,
      )
    }
    const recipient =
      keyData.buyerEmail || keyData.redeemedByEmail || null
    if (recipient) {
      const validUntilDate = keyData.expiresAt
        ? new Date(keyData.expiresAt)
        : null
      void sendCancellationEmail({
        to: recipient,
        validUntil: validUntilDate,
        reason: null,
        cancelledFrom: isPaymeSub(resource.id) ? 'payme-direct' : 'paypal-direct',
        tier: keyData.tier,
        refund: owed ? { status: 'manual' } : undefined,
      }).catch((err) => {
        console.error(
          '[webhook] cancellation email failed for',
          keyDocSnap.id,
          err,
        )
      })
    }
  }

  return {
    ok: true,
    summary: `marked ${keyDocSnap.id} as ${event.event_type}`,
  }
}

async function handleSubscriptionSuspended(
  event: PayPalWebhookEvent,
): Promise<{ ok: boolean; summary: string; error?: string }> {
  const resource = event.resource as { id: string } | undefined
  if (!resource?.id) return { ok: false, summary: 'no subscription id' }
  const db = getDb()
  const keys = await db
    .collection('productKeys')
    .where('subscriptionId', '==', resource.id)
    .limit(1)
    .get()
  if (keys.empty) return { ok: true, summary: `no key for ${resource.id}` }
  await keys.docs[0].ref.update({ subscriptionStatus: 'past_due' })
  return { ok: true, summary: `marked ${keys.docs[0].id} as past_due` }
}

/**
 * BILLING.SUBSCRIPTION.PAYMENT.FAILED — fired by PayPal when an
 * attempted recurring charge fails (declined card, insufficient
 * funds, expired card, etc.). PayPal will retry on its own retry
 * schedule (typically 3 attempts over ~5 days) before transitioning
 * the subscription to SUSPENDED.
 *
 * We notify the buyer immediately so they have time to update their
 * payment method before PayPal exhausts retries — losing access is
 * a bad customer experience, especially when fixable. Also stamp
 * the key with paymentFailedAt + paymentFailureCount so the admin
 * panel can surface "at risk" subscriptions, and emit a loud
 * console.error so Vercel logs are searchable for forensics.
 *
 * Best-effort email — a Gmail failure shouldn't fail the webhook
 * (PayPal would retry, double-noting the failure in our event log).
 */
async function handlePaymentFailed(
  event: PayPalWebhookEvent,
): Promise<{ ok: boolean; summary: string; error?: string }> {
  const resource = event.resource as { id?: string; quiet?: boolean } | undefined
  const subscriptionId = resource?.id
  if (!subscriptionId) {
    return { ok: true, summary: 'payment-failed without subscription id — ignored' }
  }
  const db = getDb()
  const keys = await db
    .collection('productKeys')
    .where('subscriptionId', '==', subscriptionId)
    .limit(1)
    .get()
  if (keys.empty) {
    console.error(
      '[webhook] PAYMENT.FAILED for unknown subscription',
      subscriptionId,
    )
    return {
      ok: true,
      summary: `payment-failed for unknown subscription ${subscriptionId} — logged only`,
    }
  }
  const keyDoc = keys.docs[0]
  const keyData = keyDoc.data() as KeyDoc
  const recipient =
    keyData.buyerEmail || keyData.redeemedByEmail || null

  // Stamp the key for admin visibility. paymentFailureCount lets
  // the admin distinguish "blip" (1 attempt) from "they're really
  // not coming back" (3+). FieldValue.increment handles concurrent
  // updates cleanly if PayPal fires multiple FAILED events in
  // sequence before we can process them.
  await keyDoc.ref.update({
    paymentFailedAt: new Date().toISOString(),
    paymentFailureCount: FieldValue.increment(1),
  })

  console.error(
    '[webhook] PAYMENT.FAILED — buyer should update card —',
    'sub:', subscriptionId,
    'key:', keyDoc.id,
    'buyer:', recipient,
  )

  if (recipient && !resource?.quiet) {
    void sendPaymentFailedEmail({
      to: recipient,
      validUntil: keyData.expiresAt ? new Date(keyData.expiresAt) : null,
      subscriptionId,
      tier: keyData.tier,
    }).catch((err) => {
      console.error(
        '[webhook] payment-failed email failed for',
        keyDoc.id,
        err,
      )
    })
  }

  return {
    ok: true,
    summary: `notified buyer about payment failure on ${subscriptionId}`,
  }
}

/* ─────────────────────────────────────────────────────────────
 *  Create subscription (action=create-subscription)
 *
 *  Server picks the locked-in plan_id based on live pricing.
 *  Client sends ONLY `plan` and `email` — never a price or plan_id.
 * ───────────────────────────────────────────────────────────── */

/* ── Coupons ─────────────────────────────────────────────────────
 *  SECURITY MODEL: the client only ever sends the coupon CODE. The
 *  discount %, the resulting price, and the PayPal plan are all
 *  resolved server-side, with a hard cap (COUPON_MAX_PCT) and a price
 *  floor — so a forged request can never buy Pro at 0. Free Pro stays
 *  where it belongs: the admin product-keys system, not the payment
 *  path. Usage is CONSUMED only when PayPal confirms the activation
 *  (webhook), so parallel checkouts can't overdraw maxUses, and a
 *  per-email uses/ doc makes consumption idempotent + once-per-buyer.
 *  Coupons never stack with a sale price: the buyer gets the cheaper
 *  of the two. Renewals/plan-switches ignore coupons entirely (the
 *  renewal amount-guard compares against the key's locked price).
 * ──────────────────────────────────────────────────────────────── */
// Discount cap. Kept just under 100 so a coupon can never reach a FREE
// subscription — even at the cap, couponPriceFrom()'s Math.max(1, …) floor
// guarantees at least 1 unit is charged. Free Pro belongs to the admin
// product-keys system, never the payment path.
const COUPON_MAX_PCT = 99

interface CouponDoc {
  code: string
  pct: number
  plans: 'monthly' | 'yearly' | 'both'
  /** 'forever' = every charge discounted; 'first' = only the first
   *  month/year, then the standard price recurs. */
  duration: 'forever' | 'first'
  active: boolean
  expiresAt: number | null
  maxUses: number | null
  usedCount: number
  note?: string
  createdAt: string
}

function normCouponCode(raw: string): string | null {
  const c = String(raw || '')
    .trim()
    .toUpperCase()
  return /^[A-Z0-9-]{3,32}$/.test(c) ? c : null
}

function couponPriceFrom(base: number, pct: number): number {
  return Math.max(1, Math.round((base * (100 - pct)) / 100))
}

/** A tier's price for a plan: regular, and effective (a sale wins only when
 *  positive AND strictly below regular). */
function tierPrice(c: TierConfigS, plan: 'monthly' | 'yearly'): { regular: number; effective: number } {
  const regular = plan === 'monthly' ? c.priceMonthly : c.priceYearly
  const sale = plan === 'monthly' ? c.priceMonthlySale : c.priceYearlySale
  return { regular, effective: sale > 0 && sale < regular ? sale : regular }
}

/** Until when a key is PAID for. Access may run a little longer than that: PayMe
 *  can't charge on every day, and the customer isn't cut off while the charge
 *  is on its way (paymeSchedule). Prices and new periods count from here and
 *  never from the longer date — otherwise changing the plan again every day
 *  would add a free day each time. The note holds only for the expiry it was
 *  written with: a renewal, or a change by the admin, makes it void. */
function paidEndOf(k: { expiresAt?: string | null; paidThrough?: string | null; paidThroughOf?: string | null } | undefined): string | null {
  return (k?.paidThrough && k.paidThroughOf === k.expiresAt ? k.paidThrough : k?.expiresAt) || null
}

/** The part of a price difference that covers ALL the paid time that's left
 *  (to the agora): more than one period when several were bought ahead. A
 *  period is the calendar month/year ending at `expiresAtMs`. */
function upgradeProration(a: {
  diff: number
  plan: 'monthly' | 'yearly'
  expiresAtMs: number
  nowMs: number
}): number {
  const start = new Date(a.expiresAtMs)
  start.setMonth(start.getMonth() - (a.plan === 'yearly' ? 12 : 1))
  const periodMs = a.expiresAtMs - start.getTime()
  const leftMs = Math.max(0, a.expiresAtMs - a.nowMs)
  return periodMs > 0 ? round2((a.diff * leftMs) / periodMs) : 0
}

interface CheckoutQuote {
  /** what PayPal charges now (0 for a change scheduled to the period end) */
  firstCharge: number
  /** what recurs, every cycle from the first regular one */
  recurring: number
  /** single = one price; intro = one cheaper first cycle, then `recurring`;
   *  setup = `firstCharge` as a one-time setup fee now, `recurring` from the
   *  start time on */
  shape: 'single' | 'intro' | 'setup'
  /** when the new plan's first regular cycle starts: now, or at the end of
   *  the period already paid (the key's current expiry) */
  start: 'now' | 'period-end'
  /** how the webhook applies it to the key:
   *  new       — a new key;
   *  renew     — extend the same key from max(expiry, now);
   *  prorated  — higher tier NOW, expiry unchanged, full price from expiry;
   *  scheduled — nothing changes until the period end, then tier/interval
   *              switch with the first charge. */
  change: 'new' | 'renew' | 'prorated' | 'scheduled'
  why:
    | 'regular'
    | 'coupon-first'
    | 'coupon-forever'
    | 'upgrade-prorated'
    | 'upgrade-scheduled'
    | 'upgrade-full'
    | 'downgrade-scheduled'
  /** the coupon was actually used (cheaper than what the buyer had anyway) */
  couponUsed: boolean
}

/** The "forever" coupon a key carries (its pct), or null. Keys minted since
 *  the coupon-carry rule store couponDuration; for older ones a forever
 *  coupon shows as a first charge equal to the recurring price (a "first"
 *  coupon's first charge was cheaper). */
function carriedCouponPct(k: {
  couponPct?: number | null
  couponDuration?: string | null
  subscriptionPrice?: number | null
  billingHistory?: Array<{ amount?: number }> | null
}): number | null {
  const pct = typeof k.couponPct === 'number' && k.couponPct > 0 ? k.couponPct : 0
  if (!pct) return null
  if (k.couponDuration) return k.couponDuration === 'forever' ? pct : null
  const first = Array.isArray(k.billingHistory) ? k.billingHistory[0]?.amount : undefined
  return typeof first === 'number' &&
    typeof k.subscriptionPrice === 'number' &&
    Math.abs(first - k.subscriptionPrice) <= 0.01
    ? pct
    : null
}

/** What a checkout charges, and how it changes the key. `currentTier` /
 *  `currentPlan` / `currentExpiresAtMs` describe the key being renewed (plan
 *  changes); null for a new purchase. Coupons never apply to renewals or plan
 *  changes and never stack with a sale. Returns null when the tier has no
 *  price (the purchase is refused). Daniel's rules for a plan change while
 *  the paid period is still running:
 *   - upgrade, same interval: pay now only the difference for the time left
 *     (by days), get the higher tier now; the full new price starts when the
 *     paid period ends.
 *   - upgrade across intervals, or a downgrade: the paid period is used up
 *     first, on the current tier; the new plan starts at its end, with its
 *     first charge. */
function checkoutQuote(a: {
  tiers: Record<TierS, TierConfigS>
  plan: 'monthly' | 'yearly'
  tier: TierS
  currentTier: TierS | null
  /** the interval the current key was paid for (null = unknown) */
  currentPlan: 'monthly' | 'yearly' | null
  currentExpiresAtMs: number | null
  renewal: boolean
  coupon: { pct: number; duration: 'forever' | 'first' } | null
  /** A "forever" coupon the key already has: it carries over to every
   *  change on the same key (Daniel) — renewal, upgrade, downgrade, interval. */
  carriedCouponPct?: number | null
  nowMs: number
}): CheckoutQuote | null {
  const { regular, effective } = tierPrice(a.tiers[a.tier], a.plan)
  if (!(regular > 0)) return null
  // What the key's owner pays for a tier/plan: its effective price, or the
  // carried coupon off the list price when that's cheaper (no stacking).
  const pct = a.renewal && a.carriedCouponPct && a.carriedCouponPct > 0 ? a.carriedCouponPct : 0
  const ownPrice = (t: TierS, plan: 'monthly' | 'yearly') => {
    const p = tierPrice(a.tiers[t], plan)
    return pct && p.regular > 0 ? Math.min(p.effective, couponPriceFrom(p.regular, pct)) : p.effective
  }
  const price = a.renewal ? ownPrice(a.tier, a.plan) : effective
  const plain: CheckoutQuote = {
    firstCharge: price,
    recurring: price,
    shape: 'single',
    start: 'now',
    change: a.renewal ? 'renew' : 'new',
    why: 'regular',
    couponUsed: false,
  }
  if (a.renewal) {
    if (a.currentTier == null || a.currentTier === a.tier) return plain
    const running = a.currentExpiresAtMs != null && a.currentExpiresAtMs > a.nowMs
    const up = TIER_KEYS_S.indexOf(a.tier) > TIER_KEYS_S.indexOf(a.currentTier)
    // Nothing left to protect: the change is simply a new period, now.
    if (!running) return { ...plain, why: up ? 'upgrade-full' : 'regular' }
    const scheduled: CheckoutQuote = {
      firstCharge: 0,
      recurring: price,
      shape: 'single',
      start: 'period-end',
      change: 'scheduled',
      why: up ? 'upgrade-scheduled' : 'downgrade-scheduled',
      couponUsed: false,
    }
    if (!up || a.currentPlan !== a.plan) return scheduled
    const old = ownPrice(a.currentTier, a.plan)
    const diff = round2(price - old)
    // "Higher" tier that isn't dearer (odd sale setup): a plain new period.
    if (!(diff > 0)) return { ...plain, why: 'upgrade-full' }
    return {
      firstCharge: upgradeProration({ diff, plan: a.plan, expiresAtMs: a.currentExpiresAtMs as number, nowMs: a.nowMs }),
      recurring: price,
      shape: 'setup',
      start: 'period-end',
      change: 'prorated',
      why: 'upgrade-prorated',
      couponUsed: false,
    }
  }
  if (!a.coupon) return plain
  if (a.coupon.duration === 'first') {
    const intro = couponPriceFrom(effective, a.coupon.pct)
    return intro < effective
      ? { ...plain, firstCharge: intro, shape: 'intro', why: 'coupon-first', couponUsed: true }
      : plain
  }
  // 'forever': off the list price, no stacking with a sale — cheaper wins
  const forever = couponPriceFrom(regular, a.coupon.pct)
  return forever < effective
    ? { ...plain, firstCharge: forever, recurring: forever, why: 'coupon-forever', couponUsed: true }
    : plain
}

/* Per-instance guessing throttle for the public check endpoint. Serverless
 * instances are short-lived so this is best-effort — combined with the
 * generic error message and the 3-32-char charset it makes scanning codes
 * impractical without ever risking a lockout for a legit buyer. */
const couponMisses = new Map<string, { n: number; at: number }>()
function couponThrottled(ip: string): boolean {
  const m = couponMisses.get(ip)
  if (!m) return false
  if (Date.now() - m.at > 10 * 60_000) {
    couponMisses.delete(ip)
    return false
  }
  return m.n >= 15
}
function couponRegisterMiss(ip: string): void {
  const m = couponMisses.get(ip)
  if (m && Date.now() - m.at <= 10 * 60_000) m.n += 1
  else couponMisses.set(ip, { n: 1, at: Date.now() })
}

/** Validate a coupon for a purchase. `email` empty = pre-check (no
 *  per-buyer test yet). Returns the SERVER-side pct, never trusts input. */
async function resolveCoupon(
  codeRaw: string,
  plan: 'monthly' | 'yearly',
  email: string,
): Promise<
  | { ok: true; code: string; pct: number; duration: 'forever' | 'first' }
  | { ok: false; error: string }
> {
  const code = normCouponCode(codeRaw)
  if (!code) return { ok: false, error: 'קוד לא תקין' }
  const snap = await getDb().collection('coupons').doc(code).get()
  if (!snap.exists) return { ok: false, error: 'קוד לא תקין' }
  const c = snap.data() as CouponDoc
  if (!c.active) return { ok: false, error: 'קוד לא תקין' }
  if (c.expiresAt && Date.now() > c.expiresAt) {
    return { ok: false, error: 'פג תוקף הקופון' }
  }
  if (c.plans && c.plans !== 'both' && c.plans !== plan) {
    return { ok: false, error: 'הקופון לא תקף לתוכנית שנבחרה' }
  }
  if (
    typeof c.maxUses === 'number' &&
    c.maxUses > 0 &&
    (c.usedCount || 0) >= c.maxUses
  ) {
    return { ok: false, error: 'הקופון נוצל במלואו' }
  }
  // HARD server-side bounds — even a mis-written admin doc can't produce
  // a free subscription.
  const pct = Math.min(COUPON_MAX_PCT, Math.max(1, Math.round(c.pct || 0)))
  const duration = c.duration === 'first' ? 'first' : 'forever'
  if (email) {
    const use = await snap.ref.collection('uses').doc(email).get()
    if (use.exists) return { ok: false, error: 'הקופון כבר נוצל עם המייל הזה' }
  }
  return { ok: true, code, pct, duration }
}

/** Consume one use — called ONLY from the webhook after PayPal confirmed
 *  the activation. Idempotent per (coupon, email). */
async function consumeCoupon(
  code: string,
  email: string,
  subscriptionId: string,
): Promise<void> {
  const db = getDb()
  const ref = db.collection('coupons').doc(code)
  await db.runTransaction(async (tx) => {
    const useRef = ref.collection('uses').doc(email)
    const [cSnap, useSnap] = await Promise.all([tx.get(ref), tx.get(useRef)])
    if (!cSnap.exists || useSnap.exists) return
    tx.set(useRef, { email, subscriptionId, at: new Date().toISOString() })
    tx.update(ref, {
      usedCount: ((cSnap.data() as CouponDoc).usedCount || 0) + 1,
    })
  })
}

/** The PayPal plan a purchase subscribes to. One catalog per tier product
 *  (appConfig/paypal.tierPlans), keyed
 *  `${productId}:${interval}:${recurring}[:intro${intro}]:${currency}`.
 *  Keying by product keeps tiers apart even at equal prices (a coupon on Pro
 *  can land exactly on Basic's price) and retires a renamed brand's plans.
 *  Plans are reused across buyers, so coupon prices never litter PayPal. */
async function ensureTierPlan(args: {
  tier: TierS
  interval: 'monthly' | 'yearly'
  /** Recurring price. */
  amount: number
  /** One-cycle first price (upgrade difference / "first period" coupon). */
  introAmount?: number
  currency: string
}): Promise<string> {
  const productId = await getOrCreateTierProduct(args.tier)
  const intro = args.introAmount != null ? `:intro${args.introAmount.toFixed(2)}` : ''
  const k = `${productId}:${args.interval}:${args.amount.toFixed(2)}${intro}:${args.currency}`
  const ref = getDb().collection('appConfig').doc(PAYPAL_PRODUCT_DOC)
  const snap = await ref.get()
  const hit = (snap.data() as { tierPlans?: Record<string, CatalogEntry> } | undefined)
    ?.tierPlans?.[k]
  if (hit) {
    try {
      await activatePaypalPlan(hit.planId)
      return hit.planId
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const stale = msg.includes('404') || msg.includes('RESOURCE_NOT_FOUND')
      if (!stale) throw err
      // Deleted on PayPal's side — fall through; the new plan overwrites k.
    }
  }
  const planId = await createPaypalPlan({
    productId,
    name: tierPlanName(args.tier, args.interval),
    amount: args.amount,
    introAmount: args.introAmount,
    currency: args.currency,
    interval: args.interval,
  })
  const entry: CatalogEntry = {
    planId,
    amount: args.amount,
    interval: args.interval,
    currency: args.currency,
  }
  await ref.set({ tierPlans: { [k]: entry } }, { merge: true })
  return planId
}

/** Plan that charges `amount` every cycle. */
function ensurePlanForAmount(
  tier: TierS,
  interval: 'monthly' | 'yearly',
  amount: number,
  currency: string,
): Promise<string> {
  return ensureTierPlan({ tier, interval, amount, currency })
}

/** Plan for a "first period only" price: intro price for one cycle, then
 *  `recurring` forever. Keyed by BOTH prices so an intro plan never collides
 *  with a plain plan at the same recurring price. */
function ensureIntroPlan(
  tier: TierS,
  interval: 'monthly' | 'yearly',
  introAmount: number,
  recurringAmount: number,
  currency: string,
): Promise<string> {
  return ensureTierPlan({ tier, interval, amount: recurringAmount, introAmount, currency })
}

/** Public: validate a code + preview the price. Never reveals WHY an
 *  unknown code failed (anti-scanning), throttled per IP. */
async function handleCouponCheck(req: VercelRequest, res: VercelResponse) {
  const b = (req.body || {}) as { code?: string; plan?: string; tier?: string }
  const plan: 'monthly' | 'yearly' = b.plan === 'yearly' ? 'yearly' : 'monthly'
  const ip = String(req.headers['x-forwarded-for'] || '')
    .split(',')[0]
    .trim()
  if (couponThrottled(ip)) {
    return res
      .status(429)
      .json({ ok: false, error: 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות' })
  }
  const pricing = await loadCurrentPricingStrict()
  if (!pricing) {
    return res.status(503).json({ ok: false, error: 'המחיר אינו זמין כרגע' })
  }
  const r = await resolveCoupon(b.code || '', plan, '')
  if (!r.ok) {
    couponRegisterMiss(ip)
    return res.status(200).json({ ok: true, valid: false, error: r.error })
  }
  // Preview from the TIER table — the same numbers create-subscription
  // charges. This used the old single-product table, so a coupon preview could
  // quote a discount off ₪45 / ₪290 on a checkout that then billed the tier
  // price.
  const tier = normTier(b.tier)
  const tcfg = await loadTierConfig()
  const regular = plan === 'monthly' ? tcfg[tier].priceMonthly : tcfg[tier].priceYearly
  const saleRaw = plan === 'monthly' ? tcfg[tier].priceMonthlySale : tcfg[tier].priceYearlySale
  const sale: number | null = saleRaw > 0 && saleRaw < regular ? saleRaw : null
  if (!(regular > 0)) {
    return res
      .status(200)
      .json({ ok: true, valid: false, error: 'המחיר למסלול הזה אינו זמין כרגע' })
  }
  const effective = sale != null ? sale : regular
  if (r.duration === 'first') {
    // First period discounted off the CURRENT effective price; then the
    // effective price recurs. Always a strict win — no sale-vs-coupon race.
    const introPrice = couponPriceFrom(effective, r.pct)
    return res.status(200).json({
      ok: true,
      valid: true,
      pct: r.pct,
      duration: 'first',
      introPrice,
      recurringPrice: effective,
      finalPrice: introPrice,
      saleCheaper: false,
      currency: pricing.currency,
    })
  }
  // 'forever': discount off regular; buyer gets the cheaper of coupon/sale.
  const couponPrice = couponPriceFrom(regular, r.pct)
  const saleCheaper = sale != null && sale <= couponPrice
  return res.status(200).json({
    ok: true,
    valid: true,
    pct: r.pct,
    duration: 'forever',
    couponPrice,
    finalPrice: saleCheaper ? sale : couponPrice,
    saleCheaper,
    currency: pricing.currency,
  })
}

async function handleCreateSubscription(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as {
    plan?: 'monthly' | 'yearly'
    email?: string
    sessionToken?: string
    renewToken?: string
    coupon?: string
    tier?: string
    /** Present when the page took the card in PayMe's form. */
    card?: PaymeCard
  }
  if (body.card) {
    // The same purchase again (pressed twice, or its answer got lost): say how
    // it stands, before the checks below find the subscription it created.
    const known = await paymePurchase(body.card.id)
    if (known) return paymeReply(res, known)
  }
  const plan = body.plan
  let email = (body.email || '').trim().toLowerCase()
  // Optional: the buyer arrived from /account already signed-in.
  // - sessionToken: webhook auto-redeems the NEW key to this uid
  //   (used for fresh-purchase-from-account, where user has no
  //    prior key).
  // - renewToken: webhook EXTENDS the existing key referenced by
  //   the token instead of creating a new one (used by both the
  //   /account "חידוש המנוי שלי" button and the email-link
  //   renewal flow).
  // Either may be present (renewToken implies a uid via its
  // claims), neither, or both. Both invalid → guest purchase.
  //
  // On the renewal/switch path the client only knows the *masked*
  // email (we deliberately don't expose the real one to JS via the
  // renew-info endpoint). So if the client didn't send an email
  // but a valid token is present, we recover the real email
  // server-side from session claims or the productKey document.
  let linkToUid: string | null = null
  let renewKeyId: string | null = null
  // For a TIER CHANGE on an existing key (renewToken flow): the key's current
  // tier, expiry and interval — checkoutQuote prices an upgrade from them.
  let currentKeyTier: TierS | null = null
  let currentKeyExpiresAt: string | null = null
  let currentKeyPlanDays = 0
  let currentKeySubId: string | null = null
  let currentKeyCouponPct: number | null = null
  if (body.sessionToken) {
    const claims = verifySessionToken(body.sessionToken.trim())
    if (claims) {
      if (!email || claims.email.toLowerCase() === email) {
        linkToUid = claims.uid
        if (!email) email = claims.email.toLowerCase()
      }
    }
  }
  if (body.renewToken) {
    // The renew token is JWT-shaped; verify in-line rather than
    // importing the helper from renew.ts (cross-function imports
    // have been flaky in this codebase). Same HMAC scheme + the
    // shared RENEW_TOKEN_SECRET means tokens minted by either
    // file verify identically.
    const claims = verifyRenewTokenLocal(body.renewToken.trim())
    // Never fall through to a new purchase: the buyer meant to extend a key,
    // and would pay full price for a second one.
    if (!claims) {
      return res
        .status(400)
        .json({ ok: false, error: 'הקישור לחידוש כבר לא בתוקף. היכנסו לחשבון שלי ולחצו שוב על חידוש או שינוי תוכנית.' })
    }
    {
      renewKeyId = claims.key
      // The renew token's uid also implies the linkToUid — useful
      // for the email-link renewal flow where there's no session
      // (user clicked from inbox without logging into /account).
      if (!linkToUid) linkToUid = claims.uid
      // Recover the buyer email from the key document if the
      // client didn't supply one (renewal panel never has it). The
      // key's redeemedByEmail was set when the original buyer
      // bound this key — it IS the correct email for billing.
      // Always fetch the key doc — we need its tier/expiry/planDays for
      // tier-change proration, and (if missing) the buyer email.
      try {
        const keySnap = await getDb()
          .collection('productKeys')
          .doc(claims.key)
          .get()
        const keyData = keySnap.data() as
          | {
              redeemedByEmail?: string
              buyerEmail?: string
              tier?: string
              expiresAt?: string | null
              paidThrough?: string | null
              paidThroughOf?: string | null
              planDays?: number
              subscriptionPlanDays?: number
              subscriptionId?: string | null
              couponPct?: number | null
              couponDuration?: string | null
              subscriptionPrice?: number | null
              billingHistory?: Array<{ amount?: number }> | null
            }
          | undefined
        if (!keyData) {
          return res
            .status(404)
            .json({ ok: false, error: 'המנוי שרציתם לחדש כבר לא קיים. אפשר לרכוש מנוי חדש, או לפנות אלינו לעזרה.' })
        }
        {
          currentKeyCouponPct = carriedCouponPct(keyData)
          currentKeyTier = normTier(keyData.tier)
          currentKeyExpiresAt = paidEndOf(keyData)
          currentKeyPlanDays = keyData.planDays || keyData.subscriptionPlanDays || 0
          currentKeySubId = keyData.subscriptionId ?? null
          if (!email) {
            const recovered = keyData.redeemedByEmail || keyData.buyerEmail || ''
            if (recovered) email = recovered.trim().toLowerCase()
          }
        }
      } catch (err) {
        console.warn(
          '[paypal/create-subscription] renewToken key lookup failed:',
          err,
        )
        return res.status(503).json({ ok: false, error: 'לא הצלחנו לטעון את פרטי המנוי. נסו שוב בעוד רגע.' })
      }
    }
  }
  if (plan !== 'monthly' && plan !== 'yearly') {
    return res
      .status(400)
      .json({ ok: false, error: `תוכנית לא חוקית: ${plan || '(ריק)'}` })
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל לא תקינה' })
  }
  // Nobody pays for an account that can't be used.
  if (await banOf({ email })) return res.status(403).json({ ok: false, error: BLOCKED_TEXT })
  // One subscription per customer: a plan change goes through the account page
  // (renewToken), which keeps the key and stops the old subscription.
  if (!renewKeyId && (await payingKeyOf(linkToUid, email))) {
    return res.status(409).json({
      ok: false,
      error: 'כבר יש לכם מנוי פעיל. כדי לשנות תוכנית או לחדש, היכנסו לחשבון שלי באתר, וכך לא תחויבו פעמיים.',
    })
  }
  // No rate-limit on this endpoint by design.
  //
  // Earlier versions throttled per-IP (10/h) and per-email (5/h)
  // to defend against subscription-spam attacks. In practice that
  // protection blocked real customers more than it blocked
  // attackers:
  //   - A buyer who fat-fingers their card details + retries a
  //     few times can trip the 5/h email cap and then be told to
  //     "come back in an hour" mid-purchase — guaranteed lost sale.
  //   - Real spam would still create real PayPal subscriptions
  //     (we'd see them as billable activity and could refund),
  //     while every legit buyer the throttle dropped is gone for
  //     good.
  // PayPal themselves throttle subscription creation at the
  // account level and fraud-score risky cards, so the unbounded
  // path here is fenced by their infrastructure too.
  // STRICT: never charge a hardcoded fallback price. The amount must
  // come net from the DB; if we can't confirm it (doc missing /
  // Firestore down), refuse the purchase rather than create a PayPal
  // plan at the default 9/60 — a charge at the wrong price is worse
  // than a blocked sale the buyer can retry later.
  const pricing = await loadCurrentPricingStrict()
  if (!pricing) {
    return res
      .status(503)
      .json({ ok: false, error: 'המחיר אינו זמין כרגע, נסו שוב מאוחר יותר' })
  }
  const currency = pricing.currency

  // Which tier is being purchased. Absent → 'pro'.
  const tier = normTier(body.tier)
  const tcfg = await loadTierConfig()

  // ── Coupon (server-side ONLY: the client sent just a code) ──
  // Not on renewals: the renewal amount-guard compares against the key's
  // locked price, and a discounted renewal would (correctly) be refused.
  let coupon: { code: string; pct: number; duration: 'forever' | 'first' } | null = null
  if (body.coupon && !renewKeyId) {
    const r = await resolveCoupon(String(body.coupon), plan, email)
    if (!r.ok) {
      return res.status(400).json({ ok: false, error: r.error })
    }
    coupon = { code: r.code, pct: r.pct, duration: r.duration }
  }

  // The price ALWAYS comes from the tier table, through checkoutQuote() — the
  // one function tests/billing.test.ts proves (sale, coupons, plan changes).
  // There used to be a fallback to the old single-product pricing
  // (appConfig/pricing, ₪45 / ₪290) whenever a tier price was 0; an unpriced
  // tier is now refused outright — there is no second price list to fall into.
  const currentExpMs = currentKeyExpiresAt ? Date.parse(currentKeyExpiresAt) : NaN
  const quote = checkoutQuote({
    tiers: tcfg,
    plan,
    tier,
    currentTier: renewKeyId ? currentKeyTier : null,
    currentPlan: currentKeyPlanDays === 365 ? 'yearly' : currentKeyPlanDays === 30 ? 'monthly' : null,
    currentExpiresAtMs: Number.isFinite(currentExpMs) ? currentExpMs : null,
    renewal: !!renewKeyId,
    coupon,
    carriedCouponPct: renewKeyId ? currentKeyCouponPct : null,
    nowMs: Date.now(),
  })
  if (!quote) {
    return res
      .status(400)
      .json({ ok: false, error: 'המחיר למנוי זה עדיין לא הוגדר. נסו שוב מאוחר יותר.' })
  }
  // The new plan's first regular cycle starts at the end of the period
  // already paid (a prorated upgrade, an interval change, a downgrade) —
  // PayPal's start_time; null = now.
  const scheduledStartAt = quote.start === 'period-end' ? currentKeyExpiresAt : null
  // A prorated upgrade's difference is a one-time setup fee charged on
  // approval; below an agora there's nothing to charge.
  const setupFee = quote.shape === 'setup' && quote.firstCharge >= 0.01 ? quote.firstCharge : 0
  // What PayPal charges now.
  const lockedPrice = quote.firstCharge
  if (body.card) {
    const used = quote.couponUsed && coupon ? coupon : null
    return await paymeCheckout(req, res, {
      card: body.card,
      plan,
      tier,
      email,
      currency,
      quote,
      currentExpMs,
      renewKeyId,
      currentKeySubId,
      linkToUid,
      // The same note a PayPal purchase leaves for the activation (below).
      pending: {
        plan,
        tier,
        email,
        currency,
        createdAt: new Date().toISOString(),
        linkToUid,
        renewKeyId,
        couponCode: used ? used.code : null,
        couponPct: used ? used.pct : null,
        change: quote.change,
        scheduledStartAt,
        recurringPrice: quote.recurring,
        pricedUntil: currentKeyExpiresAt,
        replacesSubId: renewKeyId && currentKeySubId ? currentKeySubId : null,
      },
    })
  }
  const planId: string | null =
    quote.shape === 'intro'
      ? await ensureIntroPlan(tier, plan, quote.firstCharge, quote.recurring, currency)
      : await ensurePlanForAmount(tier, plan, quote.recurring, currency)
  const couponApplied = quote.couponUsed && coupon ? { code: coupon.code, pct: coupon.pct } : null
  if (!planId) {
    return res
      .status(500)
      .json({ ok: false, error: 'תצורת תוכנית לא תקינה. נסה שוב' })
  }
  const subscription = await paypalCall<{
    id: string
    status: string
    links: Array<{ rel: string; href: string; method: string }>
  }>('POST', '/v1/billing/subscriptions', {
    plan_id: planId,
    subscriber: { email_address: email },
    // A plan change while the paid period runs: the new plan's first regular
    // charge lands exactly when that period ends.
    ...(scheduledStartAt ? { start_time: scheduledStartAt } : {}),
    // Prorated upgrade: the difference for the time left, charged once on
    // approval. A failed setup fee cancels the subscription — the higher
    // tier is never handed out unpaid.
    ...(setupFee > 0
      ? {
          plan: {
            payment_preferences: {
              setup_fee: { value: setupFee.toFixed(2), currency_code: currency },
              setup_fee_failure_action: 'CANCEL',
            },
          },
        }
      : {}),
    application_context: {
      brand_name: PAYPAL_BRAND,
      locale: 'he-IL',
      shipping_preference: 'NO_SHIPPING',
      user_action: 'SUBSCRIBE_NOW',
      payment_method: {
        // Tried 'UNRESTRICTED' here to see if it would soften the
        // "create PayPal account" toggle on the hosted checkout
        // page. PayPal rejected the value as INVALID_PARAMETER_VALUE
        // (the field's enum is documented as PAYPAL | PAYPAL_CREDIT
        // only for v1 subscriptions). Reverted. The account-upsell
        // toggle is PayPal-controlled with no SDK escape hatch on
        // the subscription path — see the conversation log.
        payer_selected: 'PAYPAL',
        payee_preferred: 'IMMEDIATE_PAYMENT_REQUIRED',
      },
      return_url: `${buyerOrigin(req)}/buy?subscribed=1`,
      cancel_url: `${buyerOrigin(req)}/buy?cancelled=1`,
    },
  })
  const approval = subscription.links.find((l) => l.rel === 'approve')
  if (!approval) {
    return res
      .status(500)
      .json({ ok: false, error: 'PayPal לא החזיר קישור אישור' })
  }
  const db = getDb()
  await db.collection('pendingSubscriptions').doc(subscription.id).set({
    subscriptionId: subscription.id,
    plan,
    // The purchased tier — the webhook stamps it on the minted key so
    // entitlement resolves to the right level.
    tier,
    email,
    planId,
    lockedPrice,
    currency,
    createdAt: new Date().toISOString(),
    status: subscription.status,
    // null = guest purchase, redeem manually inside the app.
    // string = signed-in buyer; webhook auto-redeems to this uid.
    linkToUid,
    // null = create a new key. string = extend this existing key
    // instead. Used by the /account "חידוש המנוי שלי" button + the
    // email-link renewal flow so the SAME key's expiry rolls
    // forward (instead of the user ending up with two keys, an
    // expired one and a fresh one).
    renewKeyId,
    // Coupon that produced lockedPrice (null = none). Consumed by the
    // webhook only after PayPal confirms the activation.
    couponCode: couponApplied ? couponApplied.code : null,
    couponPct: couponApplied ? couponApplied.pct : null,
    // How the webhook applies this to the key (see CheckoutQuote.change),
    // the start of the new plan's first regular cycle (null = now), the
    // prorated difference charged now, and the subscription it replaces —
    // cancelled by the webhook once this one is approved, never before.
    change: quote.change,
    scheduledStartAt: scheduledStartAt || null,
    setupFee,
    recurringPrice: quote.recurring,
    // The paid time the difference was priced for.
    pricedUntil: currentKeyExpiresAt,
    replacesSubId: renewKeyId && currentKeySubId ? currentKeySubId : null,
  })
  return res.status(200).json({
    ok: true,
    approvalUrl: approval.href,
    subscriptionId: subscription.id,
  })
}

/* ─────────────────────────────────────────────────────────────
 *  Session (action=session) — login + initial subscription list
 * ───────────────────────────────────────────────────────────── */

async function handleSession(req: VercelRequest, res: VercelResponse) {
  const body = req.body as { email?: string; password?: string }
  const email = (body.email || '').trim().toLowerCase()
  const password = body.password || ''
  if (!email || !password) {
    return res.status(400).json({ ok: false, error: 'יש להזין אימייל וסיסמה' })
  }
  const apiKey = process.env.FIREBASE_WEB_API_KEY
  if (!apiKey) {
    return res
      .status(500)
      .json({ ok: false, error: 'שירות ההתחברות לא מוגדר. פנו לתמיכה.' })
  }
  let uid: string
  try {
    const authRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: false }),
      },
    )
    const auth = (await authRes.json()) as IdentityResponse
    if (!authRes.ok || !auth.localId) {
      return res
        .status(401)
        .json({ ok: false, error: mapAuthError(auth.error?.message) })
    }
    uid = auth.localId
  } catch (err) {
    console.error('session auth failed', err)
    return res
      .status(502)
      .json({ ok: false, error: 'שירות ההתחברות אינו זמין כרגע. נסו שוב.' })
  }
  // Email-verified gate. Otherwise an attacker who registered
  // victim@example.com directly via Firebase REST (with their own
  // password) could log in here and SSO-in to all of victim's
  // subscriptions tied to that buyerEmail. signInWithPassword
  // doesn't return emailVerified in the response, so we look it
  // up with the Admin SDK.
  if (emailVerificationEnforced()) {
    try {
      const { getAuth } = await import('firebase-admin/auth')
      const userRecord = await getAuth(getFirebase()).getUser(uid)
      if (!userRecord.emailVerified) {
        return res.status(403).json({
          ok: false,
          error: 'יש לאמת את כתובת המייל לפני התחברות. הירשם מחדש בתוכנה.',
        })
      }
    } catch (err) {
      console.error('[paypal/session] email-verified lookup failed', err)
      return res
        .status(502)
        .json({ ok: false, error: 'שירות ההתחברות אינו זמין כרגע. נסו שוב.' })
    }
  }
  return await respondWithSession(res, { uid, email })
}

/* ─────────────────────────────────────────────────────────────
 *  Restore-session (action=restore-session) — sessionStorage rehydrate
 *
 *  After a buyer signs in on /account OR on /buy ("כבר יש לי
 *  מנוי"), the frontend stashes the session token in
 *  sessionStorage so subsequent page loads within the same tab
 *  don't have to re-prompt for a password. On mount, the page
 *  calls THIS endpoint with the stored token: we verify the JWT
 *  (HMAC + exp claim), and if it's still valid we replay the
 *  same {profile, subscriptions, token} response that handleSession
 *  produces. If the token is expired or signature-invalid, we
 *  401 — the frontend clears its sessionStorage and falls through
 *  to the login form.
 *
 *  Why a separate endpoint (vs reusing handleSession): handleSession
 *  requires email+password and re-authenticates against Firebase.
 *  We don't have the password here (deliberately — we never store
 *  it client-side), only the previously-issued session token. And
 *  there's no reason to re-hit Firebase Auth — the token alone
 *  proves the user authenticated successfully within the last
 *  SESSION_TTL_SECONDS, which is all the trust we need.
 *
 *  Response: identical shape to action=session for client symmetry
 *  (the AccountPage uses the same setToken/setProfile/setSubs
 *  setters whether the session came from a fresh login or a
 *  restore).
 * ───────────────────────────────────────────────────────────── */
async function handleRestoreSession(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { token?: string }
  const token = (body.token || '').trim()
  if (!token) {
    return res.status(400).json({ ok: false, error: 'missing token' })
  }
  const claims = verifySessionToken(token)
  if (!claims) {
    // Expired or tampered. Frontend interprets 401 as "clear
    // sessionStorage and show login form" — no error message
    // needed because the user didn't actively do anything.
    return res.status(401).json({ ok: false, error: 'session expired' })
  }
  return await respondWithSession(res, {
    uid: claims.uid,
    email: claims.email,
  })
}

/* ─────────────────────────────────────────────────────────────
 *  SSO (action=sso) — auto-login from desktop app
 *
 *  The desktop app already has a logged-in Firebase user. Instead
 *  of forcing the user to type their password again on the web
 *  /account page, the app fetches a fresh Firebase ID token and
 *  passes it here. We verify the token against Firebase (the cheap,
 *  cryptographically-safe equivalent of a password) and mint the
 *  same session JWT the password-based handleSession would issue.
 *
 *  Why ID-token-as-auth is safe here:
 *    - Firebase ID tokens are short-lived (1h) and signed by
 *      Google's keys; only Firebase can mint a valid one for a
 *      given uid. Anyone with a fresh ID token already controls
 *      that account.
 *    - The token is transferred in the URL fragment (after `#`),
 *      which the browser NEVER sends to servers in fetch requests.
 *      The website JS reads it and immediately strips it from the
 *      URL via history.replaceState before any other navigation.
 *    - We only return a session for the matching uid — no token
 *      grants admin powers or access to other users' data.
 *
 *  Request body: { idToken: string }
 *  Response: identical shape to action=session
 * ───────────────────────────────────────────────────────────── */
async function handleSso(req: VercelRequest, res: VercelResponse) {
  const body = req.body as { idToken?: string }
  const idToken = (body.idToken || '').trim()
  if (!idToken) {
    return res.status(400).json({ ok: false, error: 'missing id token' })
  }
  let uid: string
  let email: string
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const decoded = await getAuth(getFirebase()).verifyIdToken(idToken, true)
    uid = decoded.uid
    email = (decoded.email || '').toLowerCase()
    if (!email) {
      return res
        .status(400)
        .json({ ok: false, error: 'id token has no email claim' })
    }
    // Email-verified gate. Without this, anyone could register
    // `victim@example.com` directly via the Firebase REST API
    // (no need to actually own the inbox), and then SSO-in to
    // surface every subscription on the system tied to that
    // buyerEmail — including the ability to cancel them. The
    // sign-up flow goes through /api/paypal?action=signup-verify
    // -code which creates users with emailVerified=true; the
    // one-shot migration grandfathers in pre-existing accounts.
    if (emailVerificationEnforced() && !decoded.email_verified) {
      return res.status(403).json({
        ok: false,
        error: 'יש לאמת את כתובת המייל לפני התחברות. הירשם מחדש בתוכנה.',
      })
    }
  } catch (err) {
    console.error('[paypal/sso] token verification failed', err)
    return res.status(401).json({ ok: false, error: 'invalid id token' })
  }
  return await respondWithSession(res, { uid, email })
}

interface SubscriptionSummary {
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
  tier: string
}

interface ProfileSummary {
  email: string
  plan: 'admin' | 'pro' | 'free'
  planLabel: string
  /** The real tier, so the page can say "Ultra" instead of collapsing every
   *  paid plan into "Pro". */
  tier: 'free' | 'basic' | 'pro' | 'ultra'
  /** Where the access comes from. A plan granted from the admin panel or an
   *  approved trial has no PayPal subscription and no key, so without this the
   *  page has nothing to render but "you have no plan" — which is what it used
   *  to do, contradicting the app. */
  accessSource: 'paypal' | 'key' | 'grant' | 'trial' | 'admin' | 'beta' | 'none'
  keyLast8: string | null
  /** When the product KEY expires — still shown next to the key itself. */
  validUntil: string | null
  /** When the ACCESS ends, from whatever grants it. null with a paid tier
   *  means unlimited (an admin grant carries no end date). */
  accessUntil: string | null
  hasActiveSubscription: boolean
  /** Current state of the marketing email opt-in flag in
   *  users/{uid}. The /account page surfaces this as a toggle so
   *  the user can flip it from inside the app, satisfying the
   *  "you can unsubscribe at any time" promise in the signup
   *  checkbox text. */
  marketingOptIn: boolean
}

/**
 * Shared post-auth response for session + sso. Loads the user's
 * subscriptions, computes a profile summary (so the website can
 * render the account page without a second roundtrip), and signs
 * a session JWT.
 *
 * Wrapped in try/catch because earlier the Firestore queries here
 * were crashing the function at the Node runtime layer (escaping
 * the dispatcher try/catch); keep the defensive layer so a future
 * regression still surfaces as a JSON 500 the client can render.
 */
async function respondWithSession(
  res: VercelResponse,
  args: { uid: string; email: string },
) {
  const { uid, email } = args
  try {
    const db = getDb()
    // `.limit(50)` is a runaway guard — a real user has 1-3 keys
    // (one active + a couple of historical/replaced ones). 50 is far
    // above any legitimate count, so no real account is affected; it
    // just stops this scan from reading an unbounded number of docs
    // if something ever goes wrong. Single equality + limit → no
    // composite index needed, can't break the query.
    const ownedSnap = await db
      .collection('productKeys')
      .where('redeemedBy', '==', uid)
      .limit(50)
      .get()
    const subs: SubscriptionSummary[] = []
    const ownedKeyDocs: KeyDoc[] = []

    function pushSub(k: KeyDoc) {
      if (!k.subscriptionId) return
      if (subs.some((s) => s.subscriptionId === k.subscriptionId)) return
      const days = typeof k.subscriptionPlanDays === 'number' ? k.subscriptionPlanDays : 30
      subs.push({
        key: typeof k.key === 'string' ? k.key : '',
        subscriptionId: k.subscriptionId,
        // Normalize to UPPERCASE for the wire. Backend writes
        // 'active' / 'cancelled' / 'past_due' / 'expired' to
        // Firestore (lowercase) but PayPal's own API + the
        // frontend's status checks (sub.status === 'ACTIVE',
        // 'CANCELLED', 'SUSPENDED') expect UPPERCASE. Without
        // this the AccountPage's cancel button never appears
        // because isActive = ('active' === 'ACTIVE') = false.
        // Historical Firestore data stays as-is; only the API
        // response is normalized.
        status:
          typeof k.subscriptionStatus === 'string'
            ? k.subscriptionStatus.toUpperCase()
            : 'UNKNOWN',
        expiresAt: typeof k.expiresAt === 'string' ? k.expiresAt : null,
        startedAt: typeof k.subscriptionStartedAt === 'string' ? k.subscriptionStartedAt : null,
        cancelledAt:
          typeof k.subscriptionCancelledAt === 'string' ? k.subscriptionCancelledAt : null,
        price: typeof k.subscriptionPrice === 'number' ? k.subscriptionPrice : null,
        currency: typeof k.subscriptionCurrency === 'string' ? k.subscriptionCurrency : 'ILS',
        planDays: days,
        cycleLabel: days >= 300 ? 'שנתי' : 'חודשי',
        tier: normTier(k.tier),
      })
    }

    for (const doc of ownedSnap.docs) {
      const k = doc.data() as KeyDoc
      ownedKeyDocs.push(k)
      pushSub(k)
    }

    // Buyer-only subscriptions (user subscribed but hasn't redeemed
    // the key in the app yet) — query by buyerEmail and filter in
    // JS rather than using a compound `.where(..., '==', null)`
    // query (which crashed the runtime on some firebase-admin
    // versions).
    const buyerSnap = await db
      .collection('productKeys')
      .where('buyerEmail', '==', email)
      .limit(50)
      .get()
    for (const doc of buyerSnap.docs) {
      const k = doc.data() as KeyDoc
      if (k.redeemedBy && k.redeemedBy !== uid) continue
      pushSub(k)
    }

    subs.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''))

    // Compute profile summary so the website /account page can
    // render the user card without a second backend roundtrip.
    const isAdmin = ADMIN_EMAILS.includes(email)
    // Pick the longest-lived owned key for the "active key" display.
    // Active = expiresAt in the future. Falls back to most-recently-
    // created if no active keys (so user sees their last key, e.g.
    // expired).
    let primaryKey: KeyDoc | null = null
    for (const k of ownedKeyDocs) {
      const expMs = typeof k.expiresAt === 'string' ? Date.parse(k.expiresAt) : 0
      if (!primaryKey) {
        primaryKey = k
        continue
      }
      const currentExpMs =
        typeof primaryKey.expiresAt === 'string' ? Date.parse(primaryKey.expiresAt) : 0
      if (expMs > currentExpMs) primaryKey = k
    }
    const primaryKeyStr =
      primaryKey && typeof primaryKey.key === 'string' ? primaryKey.key : null
    const primaryExpiresAt =
      primaryKey && typeof primaryKey.expiresAt === 'string'
        ? primaryKey.expiresAt
        : null
    // Use the grace-aware entitlement check rather than a raw
    // expiresAt > now comparison. This means a buyer whose key
    // expired in the last 24h but whose subscriptionStatus is
    // still 'active' (PayPal in retry, or webhook delayed) keeps
    // their Pro badge here — matches what the desktop app and
    // routing engine will see too.
    const primaryIsActive = isProEntitlementActive({
      expiresAt: primaryExpiresAt,
      subscriptionStatus:
        typeof primaryKey?.subscriptionStatus === 'string'
          ? primaryKey.subscriptionStatus
          : null,
    })
    const hasActiveSub = subs.some(
      (s) => s.status === 'ACTIVE' || s.status === 'APPROVAL_PENDING',
    )

    // Read the user doc: marketing-opt-in, and the entitlement signals that
    // live on the ACCOUNT rather than on a product key.
    //
    // Everything above this point looks only at productKeys, which is how the
    // account page used to tell a paying user from a free one. That misses the
    // two ways access is granted without a purchase — an admin setting
    // `subscription` from the panel, and an approved trial — so a user the app
    // correctly showed as Ultra was told here they had no plan at all. The
    // app, the seat allocator and every server gate already read these fields;
    // this page was the last surface that didn't.
    //
    // Best-effort on marketing-opt-in specifically: a missing doc or field
    // means false (the safe default per Israeli תקשורת sec. 30א — never assume
    // opt-in). The tier falls back to whatever the keys said.
    let marketingOptIn = false
    let accountTier: TierS = 'free'
    let trialActive = false
    let trialUntil: string | null = null
    let roleAdmin = false
    try {
      const userSnap = await db.collection('users').doc(uid).get()
      if (userSnap.exists) {
        const d = userSnap.data() as {
          marketingOptIn?: unknown
          subscription?: unknown
          role?: unknown
          trialStatus?: unknown
          trialExpiresAt?: unknown
        }
        marketingOptIn = d.marketingOptIn === true
        accountTier = entTier(d.subscription)
        roleAdmin = d.role === 'admin'
        const trialExp =
          d.trialStatus === 'approved' ? Date.parse(String(d.trialExpiresAt ?? '')) : NaN
        trialActive = Number.isFinite(trialExp) && trialExp > Date.now()
        if (trialActive) trialUntil = new Date(trialExp).toISOString()
      }
    } catch (err) {
      console.warn('[paypal/session] user-doc lookup failed:', err)
    }

    // Open beta hands everyone Ultra in the app — say so here too, or the page
    // contradicts the product the user is actually running.
    let betaOn = false
    try {
      const cfg = await db.collection('appConfig').doc('global').get()
      betaOn = cfg.exists && cfg.data()?.betaMode === true
    } catch {
      /* not being able to read the flag just means "not in beta" */
    }

    // Highest of every signal, exactly like resolveTier server-side and in the
    // app. `primaryIsActive` is the grace-aware key check computed above.
    // normTier (not entTier) for the key: its 'pro' fallback is exactly right
    // here, because a key minted before the tier migration has no `tier` field
    // and every one of those was sold as Pro.
    const keyTier: TierS = primaryIsActive ? normTier(primaryKey?.tier) : 'free'
    let tier: TierS = maxTierS(accountTier, keyTier)
    if (trialActive) tier = maxTierS(tier, 'pro')
    if (isAdmin || roleAdmin || betaOn) tier = 'ultra'

    // WHY the user has access — the account page needs this to explain a plan
    // that has no PayPal subscription behind it and no key to show.
    const accessSource: ProfileSummary['accessSource'] =
      isAdmin || roleAdmin
        ? 'admin'
        : betaOn
          ? 'beta'
          : hasActiveSub
            ? 'paypal'
            : keyTier !== 'free'
              ? 'key'
              : accountTier !== 'free'
                ? 'grant'
                : trialActive
                  ? 'trial'
                  : 'none'

    // When the access ENDS — which is not the same as when the key expires.
    // An admin-granted plan has no end date at all, and a trial's end lives on
    // the user doc; printing the key's stale date for either is how a live
    // account ended up showing "פג תוקף".
    const accessUntil =
      accessSource === 'trial'
        ? trialUntil
        : accessSource === 'grant' ||
            accessSource === 'admin' ||
            accessSource === 'beta'
          ? null
          : primaryExpiresAt

    const isPaid = tier !== 'free'
    const profile: ProfileSummary = {
      email,
      // `plan` stays the old three-value field so nothing that reads it
      // breaks; `tier` carries the real one.
      plan: isAdmin || roleAdmin ? 'admin' : isPaid ? 'pro' : 'free',
      planLabel: isAdmin || roleAdmin ? 'Admin' : TIER_LABEL_S[tier],
      tier,
      accessSource,
      keyLast8: primaryKeyStr ? primaryKeyStr.slice(-8) : null,
      validUntil: primaryExpiresAt,
      accessUntil,
      hasActiveSubscription: hasActiveSub,
      marketingOptIn,
    }

    const token = signSessionToken({
      uid,
      email,
      subscriptionIds: subs.map((s) => s.subscriptionId),
    })
    return res
      .status(200)
      .json({ ok: true, token, email, profile, subscriptions: subs })
  } catch (err) {
    console.error('[paypal/session] post-auth failure:', err)
    const message =
      err instanceof Error ? err.message : 'שגיאה בלתי צפויה בטעינת המנויים'
    return res.status(500).json({ ok: false, error: message })
  }
}

/* ─────────────────────────────────────────────────────────────
 *  Status (action=status) — refresh subscriptions for an existing session
 * ───────────────────────────────────────────────────────────── */

async function handleStatus(req: VercelRequest, res: VercelResponse) {
  const body = req.body as { token?: string }
  const token = (body.token || '').trim()
  if (!token) return res.status(400).json({ ok: false, error: 'חסר סשן' })
  const claims = verifySessionToken(token)
  if (!claims) {
    return res
      .status(401)
      .json({ ok: false, error: 'הסשן פג. התחבר שוב מדף הניהול.' })
  }
  if (claims.subscriptionIds.length === 0) {
    return res
      .status(200)
      .json({ ok: true, email: claims.email, subscriptions: [] })
  }
  const db = getDb()
  const snap = await db
    .collection('productKeys')
    .where('subscriptionId', 'in', claims.subscriptionIds.slice(0, 30))
    .get()
  const subs = snap.docs.map((doc) => {
    const k = doc.data() as KeyDoc
    return {
      key: k.key || '',
      subscriptionId: k.subscriptionId || '',
      status: k.subscriptionStatus || 'unknown',
      expiresAt: k.expiresAt || null,
      startedAt: k.subscriptionStartedAt || null,
      cancelledAt: k.subscriptionCancelledAt || null,
      price: k.subscriptionPrice ?? null,
      currency: k.subscriptionCurrency || 'ILS',
      planDays: k.subscriptionPlanDays || 30,
      cycleLabel: (k.subscriptionPlanDays || 30) === 30 ? 'חודשי' : 'שנתי',
    }
  })
  return res
    .status(200)
    .json({ ok: true, email: claims.email, subscriptions: subs })
}

/* ─────────────────────────────────────────────────────────────
 *  Cancel (action=cancel) — user cancels their subscription
 * ───────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────
 *  Cancellation with a prorated refund
 *
 *  A subscription is an ongoing deal with no end date, billed per cycle.
 *  Cancelling ends it (Consumer Protection Law s.13ד) and the unused part
 *  of a prepaid year comes back. That refund is what keeps a yearly plan an
 *  open-ended subscription instead of a fixed one-year deal, whose automatic
 *  renewal would need fresh consent near the end of the year (s.13א) — the
 *  MyHeritage class-action settlement moved to exactly this model.
 *
 *  Rules (Daniel, 2026-09-25):
 *   - within 14 days of the first purchase (the cooling-off period): the
 *     whole charge back, minus the cancellation fee;
 *   - yearly, later: the charge minus the tier's REGULAR monthly price for
 *     every month started (a started month counts in full), minus the fee —
 *     so buying yearly and leaving early costs what monthly would have;
 *   - monthly, later: no refund; access runs to the end of the paid month.
 *  Fee = the admin-set % of the regular monthly price, never more than 5% of
 *  the charge or ₪100, the statutory cap on cancellation fees.
 *  A charge that isn't a plain full-price cycle (an upgrade difference, a
 *  first-period coupon) is refunded by hand: the flow cancels, tells the
 *  customer, and alerts the admin.
 * ───────────────────────────────────────────────────────────── */
const COOLING_OFF_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000
const AVG_MONTH_DAYS = 365.25 / 12

interface CancelTerms {
  plan: 'monthly' | 'yearly'
  tier: TierS
  /** refund = automatic refund now; no-refund = nothing comes back, access
   *  runs to the end of the paid period; manual = the admin computes it. */
  mode: 'refund' | 'no-refund' | 'manual'
  coolingOff: boolean
  charge: { amount: number; currency: string; at: string } | null
  monthsUsed: number
  monthlyPrice: number
  usedValue: number
  fee: number
  refund: number
  /** When access stops: now for a refund, the end of the paid period otherwise. */
  accessEndsAt: string | null
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** Work out what cancelling this subscription right now means, from the
 *  real last PayPal charge. Server-only data (the capture id) stays out of
 *  what the customer sees. */
async function computeCancelTerms(
  key: KeyDoc & { billingHistory?: unknown[] },
  subscriptionId: string,
): Promise<{ terms: CancelTerms; captureId: string | null }> {
  const planDays = key.planDays || key.subscriptionPlanDays || 30
  const plan: 'monthly' | 'yearly' = planDays >= 360 ? 'yearly' : 'monthly'
  const tier = normTier(key.tier)
  const base: CancelTerms = {
    plan,
    tier,
    mode: 'no-refund',
    coolingOff: false,
    charge: null,
    monthsUsed: 0,
    monthlyPrice: 0,
    usedValue: 0,
    fee: 0,
    refund: 0,
    accessEndsAt: key.expiresAt || null,
  }

  // The last completed charge on this subscription, straight from PayPal.
  const end = new Date()
  const start = new Date(end.getTime() - 730 * DAY_MS)
  let latest: { id: string; amount: number; currency: string; time: string } | null = null
  let completedCount = 0
  const payload = await paypalCall<PaypalTransactionPayload>(
    'GET',
    `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/transactions?start_time=${encodeURIComponent(
      start.toISOString(),
    )}&end_time=${encodeURIComponent(end.toISOString())}`,
  )
  for (const t of payload.transactions ?? []) {
    if ((t.status || '').toUpperCase() !== 'COMPLETED') continue
    const g = t.amount_with_breakdown?.gross_amount
    const amount = Number(g?.value)
    if (!t.id || !(amount > 0)) continue
    completedCount++
    if (!latest || String(t.time || '') > latest.time) {
      latest = { id: t.id, amount, currency: g?.currency_code || 'ILS', time: String(t.time || '') }
    }
  }
  if (!latest) return { terms: base, captureId: null }

  const { tiers, settings } = await loadTierDocRaw()
  const finalCfg = withVatS(tiers, settings)
  const terms = cancelMath({
    plan,
    tier,
    charge: { amount: latest.amount, currency: latest.currency, at: latest.time },
    completedCount,
    priorCharges: Array.isArray(key.billingHistory) ? key.billingHistory.length : 0,
    subscriptionPrice: key.subscriptionPrice,
    regularMonthly: finalCfg[tier].priceMonthly,
    feePct: settings.cancelFeePct,
    nowMs: Date.now(),
    expiresAt: paidEndOf(key),
  })
  return { terms, captureId: latest.id }
}

/** The refund arithmetic, pure — every rule from the block comment above,
 *  and nothing that talks to PayPal or Firestore (so it can be tested). */
function cancelMath(a: {
  plan: 'monthly' | 'yearly'
  tier: TierS
  charge: { amount: number; currency: string; at: string }
  /** Completed charges on this PayPal subscription. */
  completedCount: number
  /** Charges recorded on the key (all subscriptions it ever had). */
  priorCharges: number
  subscriptionPrice?: number
  /** The tier's regular monthly price, final (incl. VAT); 0 = not set. */
  regularMonthly: number
  feePct: number
  nowMs: number
  expiresAt: string | null
}): CancelTerms {
  const { plan, tier, charge } = a
  const base: CancelTerms = {
    plan,
    tier,
    mode: 'no-refund',
    coolingOff: false,
    charge,
    monthsUsed: 0,
    monthlyPrice: 0,
    usedValue: 0,
    fee: 0,
    refund: 0,
    accessEndsAt: a.expiresAt,
  }
  const monthlyPrice =
    a.regularMonthly > 0 ? a.regularMonthly : round2(charge.amount / (plan === 'yearly' ? 12 : 1))
  const fee = round2(Math.min((a.feePct / 100) * monthlyPrice, 0.05 * charge.amount, 100))
  const chargedMs = Date.parse(charge.at)
  const days = Number.isFinite(chargedMs) ? Math.max(0, (a.nowMs - chargedMs) / DAY_MS) : 9999
  const coolingOff = a.completedCount === 1 && a.priorCharges <= 1 && days <= COOLING_OFF_DAYS
  // A plain full-price cycle: what PayPal charged is the plan's own price.
  const standard =
    !(typeof a.subscriptionPrice === 'number' && a.subscriptionPrice > 0) ||
    Math.abs(charge.amount - a.subscriptionPrice) <= 0.5
  const nowIso = new Date(a.nowMs).toISOString()

  if (coolingOff) {
    const refund = round2(Math.max(0, charge.amount - fee))
    return {
      ...base,
      mode: refund > 0 ? 'refund' : 'no-refund',
      coolingOff: true,
      monthlyPrice,
      fee: refund > 0 ? fee : 0,
      refund,
      accessEndsAt: refund > 0 ? nowIso : base.accessEndsAt,
    }
  }
  if (plan === 'monthly') return { ...base, monthlyPrice }
  if (!standard) return { ...base, mode: 'manual', monthlyPrice }
  const monthsUsed = Math.min(12, Math.floor(days / AVG_MONTH_DAYS) + 1)
  const usedValue = round2(monthsUsed * monthlyPrice)
  const left = round2(charge.amount - usedValue)
  const refund = left > 0 ? round2(Math.max(0, left - fee)) : 0
  return {
    ...base,
    mode: refund > 0 ? 'refund' : 'no-refund',
    monthsUsed,
    monthlyPrice,
    usedValue,
    fee: refund > 0 ? fee : 0,
    refund,
    accessEndsAt: refund > 0 ? nowIso : base.accessEndsAt,
  }
}

/** Partial refund of one captured subscription payment. The request id makes
 *  a retry of the same refund a no-op at PayPal instead of a second refund.
 *  Falls back to the v1 sale endpoint for older subscription payments. */
async function refundSubscriptionCharge(
  captureId: string,
  amount: number,
  currency: string,
  note: string,
): Promise<{ id: string }> {
  const requestId = `dmp-refund-${captureId}-${amount.toFixed(2)}`
  try {
    const r = await paypalCall<{ id?: string }>(
      'POST',
      `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`,
      { amount: { value: amount.toFixed(2), currency_code: currency }, note_to_payer: note.slice(0, 250) },
      { 'PayPal-Request-Id': requestId },
    )
    return { id: r?.id || requestId }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!/RESOURCE_NOT_FOUND|INVALID_RESOURCE_ID|404/.test(message)) throw err
    const r = await paypalCall<{ id?: string }>(
      'POST',
      `/v1/payments/sale/${encodeURIComponent(captureId)}/refund`,
      { amount: { total: amount.toFixed(2), currency }, description: note.slice(0, 250) },
      { 'PayPal-Request-Id': requestId },
    )
    return { id: r?.id || requestId }
  }
}

/** Put a refund on the tax ledger so revenue, VAT and partner commission stop
 *  counting money that went back. It lands on the ledger entry of the charge
 *  it refunds (`saleId`, or the latest charge of that subscription); if that
 *  charge only lives in the key's billingHistory, the ledger entry is created
 *  from it. A refund is counted once, however often it's reported: true only
 *  the first time. */
async function recordCasualRefund(args: {
  subscriptionId: string
  key: KeyDoc & { billingHistory?: Array<{ at?: string; amount?: number; currency?: string; fee?: number; eventId?: string }>; buyerName?: string; referredBy?: string }
  amount: number
  refundId: string
  saleId?: string | null
  /** taken back by the bank or the payment company, not given back by us */
  dispute?: boolean
}): Promise<boolean> {
  try {
    const db = getDb()
    const at = new Date().toISOString()
    const snap = await db
      .collection('casualLedger')
      .where('subscriptionId', '==', args.subscriptionId)
      .get()
    const known = (d: { refunds?: Array<{ id?: string }> } | undefined) =>
      !!d?.refunds?.some((r) => r.id === args.refundId)
    if (args.saleId) await queueCredit(args.saleId, args.refundId, args.amount)
    if (snap.docs.some((d) => known(d.data()))) return false
    let target = (
      (args.saleId && snap.docs.find((d) => d.data().saleId === args.saleId)) ||
      [...snap.docs].sort((a, b) => String(b.data().at || '').localeCompare(String(a.data().at || '')))[0]
    )?.ref
    if (!target) {
      const hist = Array.isArray(args.key.billingHistory) ? args.key.billingHistory : []
      const last = hist
        .filter((h) => typeof h.amount === 'number' && h.amount > 0 && h.at)
        .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0]
      if (!last) throw new Error('no charge to record the refund on')
      const id = last.eventId || `${args.subscriptionId}:${last.at}:${last.amount}`
      target = db.collection('casualLedger').doc(id)
      await target.set(
        {
          eventId: id,
          at: last.at,
          email: args.key.buyerEmail || args.key.redeemedByEmail || '',
          name: args.key.buyerName || '',
          amount: last.amount,
          currency: (last.currency || 'ILS').toUpperCase(),
          fee: typeof last.fee === 'number' ? last.fee : 0,
          subscriptionId: args.subscriptionId,
          kind: id.startsWith('initial-') ? 'initial' : 'renewal',
          referredBy: args.key.referredBy || null,
        },
        { merge: true },
      )
    }
    const ref = target
    const chargeSale = args.saleId ? null : (await ref.get()).data()?.saleId
    if (chargeSale) await queueCredit(String(chargeSale), args.refundId, args.amount)
    return await db.runTransaction(async (tx) => {
      const charge = (await tx.get(ref)).data()
      if (known(charge)) return false
      const dispute = args.dispute === true
      const cost = refundCost(
        providerOf({ subscriptionId: args.subscriptionId, saleId: args.saleId }),
        String(charge?.currency || 'ILS'),
        dispute,
      )
      tx.set(
        ref,
        {
          refundedAmount: FieldValue.increment(args.amount),
          refunds: FieldValue.arrayUnion({ id: args.refundId, amount: args.amount, at, cost, ...(dispute ? { dispute } : {}) }),
        },
        { merge: true },
      )
      return true
    })
  } catch (err) {
    console.warn('[casualLedger] refund write failed (ignored):', err)
    await sendTelegramAlert(
      `⚠️ החזר של ${args.amount} בוצע אבל לא נרשם ביומן ההכנסות (מנוי ${args.subscriptionId}). צריך לרשום ידנית.`,
    )
    return false
  }
}

/** Cancel-flow preview: exactly what cancelling now would do, so the account
 *  page can show it before the customer confirms. Same session gate as cancel. */
async function handleCancelPreview(req: VercelRequest, res: VercelResponse) {
  const body = req.body as { token?: string; subscriptionId?: string }
  const token = (body.token || '').trim()
  const subscriptionId = (body.subscriptionId || '').trim()
  if (!token || !subscriptionId) {
    return res.status(400).json({ ok: false, error: 'חסרים פרטי בקשה' })
  }
  const claims = verifySessionToken(token)
  if (!claims) {
    return res.status(401).json({ ok: false, error: 'הסשן פג. חזור לדף הניהול והתחבר שוב.' })
  }
  if (!claims.subscriptionIds.includes(subscriptionId)) {
    return res.status(403).json({ ok: false, error: 'אין הרשאה למנוי הזה.' })
  }
  const snap = await getDb()
    .collection('productKeys')
    .where('subscriptionId', '==', subscriptionId)
    .limit(1)
    .get()
  if (snap.empty) return res.status(404).json({ ok: false, error: 'מנוי לא נמצא' })
  const key = snap.docs[0].data() as KeyDoc & { billingHistory?: unknown[] }
  try {
    const { terms } = await computeCancelTerms(key, subscriptionId)
    return res.status(200).json({ ok: true, terms })
  } catch (err) {
    console.error('[cancel-preview] failed:', err)
    return res
      .status(502)
      .json({ ok: false, error: 'לא הצלחנו לחשב כרגע את פרטי הביטול. נסו שוב בעוד רגע.' })
  }
}

async function handleCancel(req: VercelRequest, res: VercelResponse) {
  const body = req.body as {
    token?: string
    subscriptionId?: string
    reason?: string
    /** The refund the customer was shown and confirmed. If today's number
     *  differs, nothing happens and the fresh terms go back for a re-confirm. */
    expectedRefund?: number
  }
  const token = (body.token || '').trim()
  const subscriptionId = (body.subscriptionId || '').trim()
  const reason =
    (body.reason || '').slice(0, MAX_REASON_LENGTH).trim() ||
    'User cancelled via framelineapp.com/account'
  if (!token || !subscriptionId) {
    return res.status(400).json({ ok: false, error: 'חסרים פרטי בקשה' })
  }
  const claims = verifySessionToken(token)
  if (!claims) {
    return res
      .status(401)
      .json({ ok: false, error: 'הסשן פג. חזור לדף הניהול והתחבר שוב.' })
  }
  if (!claims.subscriptionIds.includes(subscriptionId)) {
    return res
      .status(403)
      .json({ ok: false, error: 'אין הרשאה לבטל את המנוי הזה.' })
  }
  const db = getDb()
  const snap = await db
    .collection('productKeys')
    .where('subscriptionId', '==', subscriptionId)
    .limit(1)
    .get()
  if (snap.empty) {
    return res.status(404).json({ ok: false, error: 'מנוי לא נמצא' })
  }
  const keyDoc = snap.docs[0]
  const key = keyDoc.data() as KeyDoc
  const ownerMatches =
    (key.redeemedBy && key.redeemedBy === claims.uid) ||
    (key.buyerEmail &&
      key.buyerEmail.toLowerCase() === claims.email.toLowerCase())
  if (!ownerMatches) {
    return res
      .status(403)
      .json({ ok: false, error: 'המנוי לא שייך לחשבון שלך' })
  }
  if (
    key.subscriptionStatus === 'cancelled' ||
    key.subscriptionStatus === 'expired'
  ) {
    return res.status(200).json({ ok: true, alreadyCancelled: true })
  }

  // One cancellation at a time per key: a double click must never become
  // two refunds. The lock is taken in a transaction and expires on its own.
  const LOCK_MS = 2 * 60 * 1000
  const gotLock = await db.runTransaction(async (tx) => {
    const fresh = await tx.get(keyDoc.ref)
    const lockedAt = Date.parse(String((fresh.data() as { cancelLockAt?: string })?.cancelLockAt || ''))
    if (Number.isFinite(lockedAt) && Date.now() - lockedAt < LOCK_MS) return false
    tx.update(keyDoc.ref, { cancelLockAt: new Date().toISOString() })
    return true
  })
  if (!gotLock) {
    return res
      .status(409)
      .json({ ok: false, error: 'הביטול כבר מתבצע. רעננו את הדף בעוד רגע.' })
  }
  const releaseLock = () => keyDoc.ref.update({ cancelLockAt: null }).catch(() => {})

  // What cancelling now means — computed here, never trusted from the page.
  let computed: { terms: CancelTerms; captureId: string | null }
  try {
    computed = await computeCancelTerms(
      key as KeyDoc & { billingHistory?: unknown[] },
      subscriptionId,
    )
  } catch (err) {
    console.error('[paypal/cancel] terms failed:', err)
    await releaseLock()
    return res
      .status(502)
      .json({ ok: false, error: 'לא הצלחנו לחשב כרגע את פרטי הביטול. נסו שוב בעוד רגע.' })
  }
  const { terms, captureId } = computed
  if (
    typeof body.expectedRefund === 'number' &&
    Math.abs(body.expectedRefund - terms.refund) > 1
  ) {
    await releaseLock()
    return res.status(409).json({
      ok: false,
      changed: true,
      terms,
      error: 'סכום ההחזר התעדכן. בדקו את הפרטים ואשרו שוב.',
    })
  }

  if (!(await cancelScheduledChange(key as Parameters<typeof cancelScheduledChange>[0], keyDoc.ref, reason))) {
    await releaseLock()
    return res.status(502).json({ ok: false, error: 'חברת הסליקה לא הגיבה לבקשת הביטול, והמנוי עדיין פעיל. נסו שוב בעוד רגע.' })
  }
  let alreadyCancelledAtPaypal = false
  try {
    await paypalCall(
      'POST',
      `/v1/billing/subscriptions/${subscriptionId}/cancel`,
      { reason },
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : 'שגיאה לא ידועה'
    if (message.includes('SUBSCRIPTION_STATUS_INVALID')) {
      alreadyCancelledAtPaypal = true
    } else {
      await releaseLock()
      return res
        .status(502)
        .json({ ok: false, error: `הביטול אצל חברת הסליקה נכשל: ${message}` })
    }
  }

  // The refund. If PayPal refuses it, the cancellation still stands and the
  // admin gets the exact amount to refund by hand.
  let refunded: { amount: number; id: string } | null = null
  let refundStatus: 'done' | 'manual' | 'none' = 'none'
  if (terms.mode === 'refund' && terms.refund > 0 && captureId && terms.charge) {
    try {
      const r = await refundSubscriptionCharge(
        captureId,
        terms.refund,
        terms.charge.currency,
        'Prorated refund on cancellation — Frameline',
      )
      refunded = { amount: terms.refund, id: r.id }
      refundStatus = 'done'
    } catch (err) {
      console.error('[paypal/cancel] refund failed:', err)
      refundStatus = 'manual'
    }
  } else if (terms.mode === 'manual') {
    refundStatus = 'manual'
  }

  const nowIso = new Date().toISOString()
  await keyDoc.ref.update({
    subscriptionStatus: 'cancelled',
    subscriptionCancelledAt: nowIso,
    subscriptionCancelReason: reason,
    cancelLockAt: null,
    // A refunded period is no longer paid for — access ends now.
    ...(refunded ? { expiresAt: nowIso } : {}),
    ...(refunded
      ? { lastRefund: { amount: refunded.amount, id: refunded.id, at: nowIso, terms } }
      : {}),
    ...(refundStatus === 'manual' ? { refundPending: { at: nowIso, terms } } : {}),
  })
  if (refunded) {
    await recordCasualRefund({
      subscriptionId,
      key: key as Parameters<typeof recordCasualRefund>[0]['key'],
      amount: refunded.amount,
      refundId: refunded.id,
      saleId: captureId,
    })
  }

  const who = key.buyerEmail || key.redeemedByEmail || claims.email
  const cur = terms.charge?.currency === 'ILS' || !terms.charge ? '₪' : terms.charge.currency + ' '
  if (refundStatus === 'done' && refunded) {
    void sendTelegramAlert(
      `↩️ ביטול עם החזר: ${who} · ${tierLabelS(terms.tier)} ${terms.plan === 'yearly' ? 'שנתי' : 'חודשי'} · הוחזרו ${cur}${refunded.amount}`,
    )
  } else if (refundStatus === 'manual') {
    void sendTelegramAlert(
      `⚠️ ביטול שדורש החזר ידני: ${who} · ${tierLabelS(terms.tier)} ${terms.plan === 'yearly' ? 'שנתי' : 'חודשי'} · חיוב אחרון ${cur}${terms.charge?.amount ?? '?'} · ${terms.mode === 'manual' ? 'חיוב לא סטנדרטי (שדרוג/קופון)' : `ההחזר האוטומטי של ${cur}${terms.refund} נכשל`}. להחזיר מפאנל הניהול.`,
    )
  }

  // Confirmation email (Israeli consumer-protection s.14ט(ב)). Best-effort —
  // a mail failure must not reverse a cancellation that already happened.
  const recipient = key.buyerEmail || key.redeemedByEmail || claims.email
  const validUntilDate = refunded
    ? new Date(nowIso)
    : key.expiresAt
      ? new Date(key.expiresAt)
      : null
  void sendCancellationEmail({
    to: recipient,
    validUntil: validUntilDate,
    reason,
    cancelledFrom: 'account',
    tier: key.tier,
    refund: refunded
      ? { status: 'done', amount: refunded.amount, currency: terms.charge?.currency || 'ILS' }
      : refundStatus === 'manual'
        ? { status: 'manual' }
        : undefined,
  }).catch((err) => {
    console.error('[paypal/cancel] confirmation email failed:', err)
  })

  return res.status(200).json({
    ok: true,
    alreadyCancelled: alreadyCancelledAtPaypal,
    refundStatus,
    refunded: refunded?.amount ?? 0,
    accessEndsAt: refunded ? nowIso : key.expiresAt || null,
  })
}

/* ─────────────────────────────────────────────────────────────
 *  Billing history (action=billing-history) — session-gated
 *
 *  Returns the full PayPal transaction history (charges, refunds,
 *  payouts) for every subscription owned by the session user. The
 *  /account page renders this as a payments table.
 *
 *  Request body: { token, subscriptionId? }
 *    - token: session JWT
 *    - subscriptionId: optional — limit to one subscription. Omit
 *      to get history for ALL of the user's subscriptions.
 *
 *  Response: { ok: true, transactions: [{ subscriptionId, ... }] }
 *
 *  PayPal's /v1/billing/subscriptions/{id}/transactions endpoint
 *  is the source of truth. We default the window to the past 2
 *  years which covers every plausible "show me my history" use
 *  case for a SaaS that just shipped.
 * ───────────────────────────────────────────────────────────── */

interface BillingTransaction {
  subscriptionId: string
  transactionId: string
  status: string
  amountValue: string
  amountCurrency: string
  time: string
  payerEmail: string | null
}

interface PaypalTransactionPayload {
  transactions?: Array<{
    id?: string
    status?: string
    amount_with_breakdown?: {
      gross_amount?: { value?: string; currency_code?: string }
    }
    payer_name?: { given_name?: string; surname?: string }
    payer_email?: string
    time?: string
  }>
}

async function handleBillingHistory(req: VercelRequest, res: VercelResponse) {
  const body = req.body as { token?: string; subscriptionId?: string }
  const claims = body.token ? verifySessionToken(body.token) : null
  if (!claims) {
    return res.status(401).json({ ok: false, error: 'invalid or expired session' })
  }

  // Determine which subscription ids to pull history for. If the
  // caller specified one, verify they own it (claims.subscriptionIds
  // was minted at session time with the full list); otherwise pull
  // history for all owned subscriptions.
  let targetIds: string[]
  if (body.subscriptionId) {
    if (!claims.subscriptionIds.includes(body.subscriptionId)) {
      return res
        .status(403)
        .json({ ok: false, error: 'subscription not owned by session user' })
    }
    targetIds = [body.subscriptionId]
  } else {
    targetIds = claims.subscriptionIds
  }

  if (targetIds.length === 0) {
    return res.status(200).json({ ok: true, transactions: [] })
  }

  // PayPal's transactions endpoint requires explicit start/end
  // time params. Pull a 2-year window — generous enough that no
  // user will ever miss anything, narrow enough to stay fast.
  const end = new Date()
  const start = new Date(end.getTime() - 730 * 24 * 60 * 60 * 1000)
  const startIso = start.toISOString()
  const endIso = end.toISOString()

  const transactions: BillingTransaction[] = []
  for (const subId of targetIds) {
    try {
      const payload = await paypalCall<PaypalTransactionPayload>(
        'GET',
        `/v1/billing/subscriptions/${encodeURIComponent(
          subId,
        )}/transactions?start_time=${encodeURIComponent(
          startIso,
        )}&end_time=${encodeURIComponent(endIso)}`,
      )
      for (const t of payload.transactions ?? []) {
        transactions.push({
          subscriptionId: subId,
          transactionId: t.id || '',
          status: t.status || 'unknown',
          amountValue: t.amount_with_breakdown?.gross_amount?.value || '0',
          amountCurrency:
            t.amount_with_breakdown?.gross_amount?.currency_code || 'ILS',
          time: t.time || '',
          payerEmail: t.payer_email || null,
        })
      }
    } catch (err) {
      // Don't fail the whole list if one subscription's history
      // fails to fetch (e.g. PayPal returns 404 for a very old
      // cancelled sub). Log + continue with the rest.
      console.warn(
        `[paypal/billing-history] subscription ${subId} fetch failed:`,
        err instanceof Error ? err.message : err,
      )
    }
  }

  // Newest first.
  transactions.sort((a, b) => b.time.localeCompare(a.time))
  return res.status(200).json({ ok: true, transactions })
}

/* ─────────────────────────────────────────────────────────────
 *  Sync plans (action=sync-plans) — admin-only
 * ───────────────────────────────────────────────────────────── */

/** Admin → write the pricing doc (appConfig/pricing). Mirrors the
 *  desktop's savePricing(): validates the shape, writes regular/sale
 *  for both plans, currency + optional saleLabel, and stamps audit
 *  fields. After this, the client calls sync-plans to push the new
 *  prices to PayPal. Gated by full 2FA (idToken + email-code). */
async function handleAdminSetPricing(req: VercelRequest, res: VercelResponse) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as {
    monthly?: { regular?: unknown; sale?: unknown }
    yearly?: { regular?: unknown; sale?: unknown }
    currency?: unknown
    saleLabel?: unknown
  }
  const posNum = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
  const monthlyRegular = posNum(body.monthly?.regular)
  const yearlyRegular = posNum(body.yearly?.regular)
  if (monthlyRegular == null || yearlyRegular == null) {
    return res
      .status(400)
      .json({ ok: false, error: 'monthly/yearly regular price required' })
  }
  const monthlySale = posNum(body.monthly?.sale)
  const yearlySale = posNum(body.yearly?.sale)
  // Sale must be strictly below regular, else ignore it.
  const doc = {
    monthly: {
      regular: monthlyRegular,
      sale: monthlySale != null && monthlySale < monthlyRegular ? monthlySale : null,
    },
    yearly: {
      regular: yearlyRegular,
      sale: yearlySale != null && yearlySale < yearlyRegular ? yearlySale : null,
    },
    currency:
      typeof body.currency === 'string' && body.currency.trim()
        ? body.currency.trim()
        : 'ILS',
    saleLabel:
      typeof body.saleLabel === 'string' && body.saleLabel.trim()
        ? body.saleLabel.trim()
        : null,
    updatedAt: new Date().toISOString(),
    updatedBy: admin,
  }
  await getDb().collection('appConfig').doc('pricing').set(doc, { merge: true })
  return res.status(200).json({ ok: true, pricing: doc })
}

/* ──────────────────────────────────────────────────────────────
 *  Per-TIER config (Free/Basic/Pro/Ultra) — the admin panel is the
 *  SOURCE OF TRUTH for prices + storage GB + every numeric quota,
 *  stored in appConfig/tiers. Code holds only the defaults/fallback.
 *  Mirror of DEFAULT_TIER_CONFIG in src/lib/tiers.ts — keep in sync.
 *  `null` = unlimited, `0` = none/unset.
 * ────────────────────────────────────────────────────────────── */
type TierS = 'free' | 'basic' | 'pro' | 'ultra'
interface TierConfigS {
  priceMonthly: number
  priceMonthlySale: number
  priceYearly: number
  priceYearlySale: number
  quotesPerMonth: number | null
  maxDownloadProjects: number | null
  transcriptionMonthlySec: number | null
  storageGb: number | null
  maxRevisionProjects: number | null
  maxDeliveryProjects: number | null
  aiMonthlyTokens: number | null
}
const DEFAULT_TIER_CONFIG_S: Record<TierS, TierConfigS> = {
  free: { priceMonthly: 0, priceMonthlySale: 0, priceYearly: 0, priceYearlySale: 0, quotesPerMonth: 1, maxDownloadProjects: 2, transcriptionMonthlySec: 300, storageGb: 0, maxRevisionProjects: 0, maxDeliveryProjects: 0, aiMonthlyTokens: 0 },
  basic: { priceMonthly: 0, priceMonthlySale: 0, priceYearly: 0, priceYearlySale: 0, quotesPerMonth: null, maxDownloadProjects: null, transcriptionMonthlySec: 3600, storageGb: 10, maxRevisionProjects: 1, maxDeliveryProjects: 1, aiMonthlyTokens: 0 },
  pro: { priceMonthly: 0, priceMonthlySale: 0, priceYearly: 0, priceYearlySale: 0, quotesPerMonth: null, maxDownloadProjects: null, transcriptionMonthlySec: null, storageGb: 50, maxRevisionProjects: 10, maxDeliveryProjects: 10, aiMonthlyTokens: 1_000_000 },
  ultra: { priceMonthly: 0, priceMonthlySale: 0, priceYearly: 0, priceYearlySale: 0, quotesPerMonth: null, maxDownloadProjects: null, transcriptionMonthlySec: null, storageGb: 100, maxRevisionProjects: 10, maxDeliveryProjects: 10, aiMonthlyTokens: 5_000_000 },
}
const TIER_KEYS_S: readonly TierS[] = ['free', 'basic', 'pro', 'ultra']

/** Hebrew-facing tier names for emails / receipts. Keep in sync with the
 *  desktop + website TIER_LABEL. Used so purchase / renewal / activation
 *  emails name the buyer's ACTUAL plan instead of a hardcoded "Pro". */
const TIER_LABEL_S: Record<TierS, string> = {
  free: 'חינם',
  basic: 'Basic',
  pro: 'Pro',
  ultra: 'Ultra',
}
function tierLabelS(v: unknown): string {
  return TIER_LABEL_S[normTier(v)]
}

/** Coerce a value to a tier; unknown/absent → 'pro' (the legacy default for
 *  the subscription path — create-subscription is only for paid tiers). */
function normTier(v: unknown): TierS {
  const s = String(v ?? '').toLowerCase()
  return (TIER_KEYS_S as readonly string[]).includes(s) ? (s as TierS) : 'pro'
}

/** The SAME coercion, but for reading an ENTITLEMENT off a stored document,
 *  where "absent" means "no plan" — never Pro. normTier's 'pro' default is
 *  right for the purchase flow (you can't buy "free") and catastrophic here:
 *  a user doc with no `subscription` field would read as a paid plan. */
function entTier(v: unknown): TierS {
  const s = String(v ?? '').toLowerCase()
  return (TIER_KEYS_S as readonly string[]).includes(s) ? (s as TierS) : 'free'
}
function maxTierS(a: TierS, b: TierS): TierS {
  return TIER_KEYS_S.indexOf(a) >= TIER_KEYS_S.indexOf(b) ? a : b
}

/** Whether the prices the admin types already include VAT. When they don't,
 *  every customer-facing price — the buy page, the PayPal charge, upgrade
 *  differences — is the typed price plus VAT: Israeli consumers must be shown
 *  and charged the full price. The stored values always stay as typed, so
 *  flipping the switch never loses what the admin entered. */
interface TierPriceSettingsS {
  pricesIncludeVat: boolean
  vatPercent: number
  /** Cancellation fee, as a % of the tier's regular monthly price. The
   *  statutory cap (5% of the charge, ₪100) is applied on top — see
   *  computeCancelTerms. */
  cancelFeePct: number
}
const DEFAULT_PRICE_SETTINGS_S: TierPriceSettingsS = {
  pricesIncludeVat: true,
  vatPercent: 18,
  cancelFeePct: 10,
}
const PRICE_FIELDS_S = ['priceMonthly', 'priceMonthlySale', 'priceYearly', 'priceYearlySale'] as const

/** appConfig/tiers exactly as the admin saved it, merged over the code
 *  defaults tier-by-tier, field-by-field (a missing field falls back safely). */
async function loadTierDocRaw(): Promise<{
  tiers: Record<TierS, TierConfigS>
  settings: TierPriceSettingsS
}> {
  let stored: Partial<Record<TierS, Partial<TierConfigS>>> = {}
  const settings = { ...DEFAULT_PRICE_SETTINGS_S }
  try {
    const snap = await getDb().collection('appConfig').doc('tiers').get()
    if (snap.exists) {
      const d = snap.data() as {
        tiers?: Partial<Record<TierS, Partial<TierConfigS>>>
        pricesIncludeVat?: unknown
        vatPercent?: unknown
        cancelFeePct?: unknown
      }
      if (d.tiers && typeof d.tiers === 'object') stored = d.tiers
      if (typeof d.cancelFeePct === 'number' && Number.isFinite(d.cancelFeePct) && d.cancelFeePct >= 0 && d.cancelFeePct <= 100) {
        settings.cancelFeePct = d.cancelFeePct
      }
      if (typeof d.pricesIncludeVat === 'boolean') settings.pricesIncludeVat = d.pricesIncludeVat
      if (typeof d.vatPercent === 'number' && Number.isFinite(d.vatPercent) && d.vatPercent >= 0 && d.vatPercent <= 100) {
        settings.vatPercent = d.vatPercent
      }
    }
  } catch {
    /* fall back to defaults */
  }
  const tiers = {} as Record<TierS, TierConfigS>
  for (const t of TIER_KEYS_S) {
    tiers[t] = { ...DEFAULT_TIER_CONFIG_S[t], ...(stored[t] ?? {}) }
  }
  return { tiers, settings }
}

/** The typed prices turned into what the customer pays (to the agora). */
function withVatS(
  tiers: Record<TierS, TierConfigS>,
  s: TierPriceSettingsS,
): Record<TierS, TierConfigS> {
  if (s.pricesIncludeVat || s.vatPercent <= 0) return tiers
  const factor = 1 + s.vatPercent / 100
  const out = {} as Record<TierS, TierConfigS>
  for (const t of TIER_KEYS_S) {
    const c = { ...tiers[t] }
    for (const f of PRICE_FIELDS_S) {
      c[f] = c[f] > 0 ? Math.round(c[f] * factor * 100) / 100 : 0
    }
    out[t] = c
  }
  return out
}

/** The tier config every charge and every public price reads — prices are
 *  final, including VAT. The admin editor reads the raw doc instead. */
async function loadTierConfig(): Promise<Record<TierS, TierConfigS>> {
  const { tiers, settings } = await loadTierDocRaw()
  return withVatS(tiers, settings)
}

/** Public read — the buy page shows per-tier prices + what each includes. */
async function handleGetTiers(_req: VercelRequest, res: VercelResponse) {
  try {
    const [tiers, payment] = await Promise.all([loadTierConfig(), publicPayment()])
    return res.status(200).json({ ok: true, tiers, payment })
  } catch (err) {
    return res
      .status(200)
      .json({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

/** Admin read (2FA session). */
async function handleAdminGetTiers(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  // Raw, as typed — plus the VAT switch, so the editor shows both what was
  // entered and what the customer will pay.
  const { tiers, settings } = await loadTierDocRaw()
  return res.status(200).json({ ok: true, tiers, ...settings, payment: await adminPayment() })
}

/** Admin write (step-up). Validates + persists the per-tier config. */
async function handleAdminSetTiers(req: VercelRequest, res: VercelResponse) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as {
    tiers?: Partial<Record<TierS, Partial<TierConfigS>>>
    pricesIncludeVat?: unknown
    vatPercent?: unknown
    cancelFeePct?: unknown
  }
  const incoming = body.tiers
  if (!incoming || typeof incoming !== 'object') {
    return res.status(400).json({ ok: false, error: 'tiers object required' })
  }
  // non-negative number, or null only for the fields that allow "unlimited".
  const num0 = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback
  const numOrNull = (v: unknown, fallback: number | null): number | null =>
    v === null ? null : typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback
  const clean = {} as Record<TierS, TierConfigS>
  for (const t of TIER_KEYS_S) {
    const src = (incoming[t] ?? {}) as Partial<TierConfigS>
    const def = DEFAULT_TIER_CONFIG_S[t]
    clean[t] = {
      priceMonthly: num0(src.priceMonthly, def.priceMonthly),
      priceMonthlySale: num0(src.priceMonthlySale, def.priceMonthlySale),
      priceYearly: num0(src.priceYearly, def.priceYearly),
      priceYearlySale: num0(src.priceYearlySale, def.priceYearlySale),
      quotesPerMonth: numOrNull(src.quotesPerMonth, def.quotesPerMonth),
      maxDownloadProjects: numOrNull(src.maxDownloadProjects, def.maxDownloadProjects),
      transcriptionMonthlySec: numOrNull(src.transcriptionMonthlySec, def.transcriptionMonthlySec),
      storageGb: numOrNull(src.storageGb, def.storageGb),
      maxRevisionProjects: numOrNull(src.maxRevisionProjects, def.maxRevisionProjects),
      maxDeliveryProjects: numOrNull(src.maxDeliveryProjects, def.maxDeliveryProjects),
      aiMonthlyTokens: numOrNull(src.aiMonthlyTokens, def.aiMonthlyTokens),
    }
  }
  // The VAT switch is optional in the request: an editor that doesn't send it
  // leaves the stored setting alone.
  const vatUpdate: Partial<TierPriceSettingsS> = {}
  if (typeof body.pricesIncludeVat === 'boolean') vatUpdate.pricesIncludeVat = body.pricesIncludeVat
  if (typeof body.vatPercent === 'number' && Number.isFinite(body.vatPercent)) {
    if (body.vatPercent < 0 || body.vatPercent > 100) {
      return res.status(400).json({ ok: false, error: 'vatPercent must be 0–100' })
    }
    vatUpdate.vatPercent = body.vatPercent
  }
  if (typeof body.cancelFeePct === 'number' && Number.isFinite(body.cancelFeePct)) {
    if (body.cancelFeePct < 0 || body.cancelFeePct > 100) {
      return res.status(400).json({ ok: false, error: 'cancelFeePct must be 0–100' })
    }
    vatUpdate.cancelFeePct = body.cancelFeePct
  }
  await getDb()
    .collection('appConfig')
    .doc('tiers')
    .set(
      { tiers: clean, ...vatUpdate, updatedAt: new Date().toISOString(), updatedBy: admin },
      { merge: true },
    )
  const { settings } = await loadTierDocRaw()
  return res.status(200).json({ ok: true, tiers: clean, ...settings })
}

async function handleSyncPlans(req: VercelRequest, res: VercelResponse) {
  // Step-up gate: gateKey + idToken + adminToken + fresh passkey
  // step-up token. Syncing PayPal plans is a sensitive catalog
  // mutation; it runs right after admin-set-pricing (also step-up) so
  // the same 2-minute step-up token covers both — no second prompt.
  const admin = await verifyAdminStepUp(req)
  if (!admin) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const pricing = await loadCurrentPricing()
  // Admin saves always force a backfill+dedupe pass — even when
  // the prices are unchanged. This gives the operator a manual
  // "clean up PayPal" lever: hit save in the admin panel and any
  // duplicate plans (from earlier races, manual creation, etc.)
  // get deactivated and the catalog is rebuilt to match reality.
  const plans = await syncPlansForPricing(pricing, { forceBackfill: true })
  return res.status(200).json({ ok: true, plans })
}

/* ─────────────────────────────────────────────────────────────
 *  Shared utilities
 * ───────────────────────────────────────────────────────────── */

function b64urlEncode(buf: Buffer): string {
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function b64urlDecode(s: string): Buffer {
  const padded = s
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(s.length + ((4 - (s.length % 4)) % 4), '=')
  return Buffer.from(padded, 'base64')
}

function tokenSecret(): Buffer {
  const s = process.env.RENEW_TOKEN_SECRET
  if (!s) throw new Error('RENEW_TOKEN_SECRET env var not set')
  // UTF-8, not hex — see capture.ts for the rationale. tldr:
  // Buffer.from(s,'hex') silently truncates non-hex chars to nothing,
  // which yields an empty HMAC key if the operator set a passphrase.
  return Buffer.from(s, 'utf8')
}

function signSessionToken(args: {
  uid: string
  email: string
  subscriptionIds: string[]
}): string {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + SESSION_TTL_SECONDS
  const claims: SessionClaims = {
    uid: args.uid,
    email: args.email,
    subscriptionIds: args.subscriptionIds,
    iat,
    exp,
  }
  const header = b64urlEncode(
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', use: 'sub-sess' })),
  )
  const payload = b64urlEncode(Buffer.from(JSON.stringify(claims)))
  const sig = b64urlEncode(
    crypto
      .createHmac('sha256', tokenSecret())
      .update(`${header}.${payload}`)
      .digest(),
  )
  return `${header}.${payload}.${sig}`
}

function verifySessionToken(token: string): SessionClaims | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [headerB64, payloadB64, sigB64] = parts
    const expected = crypto
      .createHmac('sha256', tokenSecret())
      .update(`${headerB64}.${payloadB64}`)
      .digest()
    const actual = b64urlDecode(sigB64)
    if (expected.length !== actual.length) return null
    if (!crypto.timingSafeEqual(expected, actual)) return null
    const claims = JSON.parse(
      b64urlDecode(payloadB64).toString('utf8'),
    ) as SessionClaims
    const now = Math.floor(Date.now() / 1000)
    if (claims.exp && claims.exp < now) return null
    if (!claims.uid || !claims.email) return null
    if (!Array.isArray(claims.subscriptionIds)) return null
    return claims
  } catch {
    return null
  }
}

function mapAuthError(code: string | undefined): string {
  switch (code) {
    case 'EMAIL_NOT_FOUND':
    case 'INVALID_LOGIN_CREDENTIALS':
    case 'INVALID_PASSWORD':
      return 'אימייל או סיסמה שגויים'
    case 'USER_DISABLED':
      return 'החשבון הזה הושבת. פנו לתמיכה.'
    case 'TOO_MANY_ATTEMPTS_TRY_LATER':
      return 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.'
    case 'MISSING_EMAIL':
    case 'INVALID_EMAIL':
      return 'אימייל לא תקין'
    case 'MISSING_PASSWORD':
      return 'חסרה סיסמה'
    default:
      return 'התחברות נכשלה. ודאו שהאימייל והסיסמה נכונים.'
  }
}

function generateKeyString(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const block = () => {
    let s = ''
    for (let i = 0; i < 4; i++) {
      s += alphabet[Math.floor(Math.random() * alphabet.length)]
    }
    return s
  }
  return `${block()}-${block()}-${block()}-${block()}`
}

/* ──────────────────────────────────────────────────────────────
 *  SUMIT (סאמיט) — issue a tax receipt for a paid charge
 *
 *  We collect payment via PayPal, so SUMIT is used only to ISSUE +
 *  REGISTER the legal document (חשבונית מס/קבלה). The server creates
 *  the document via SUMIT's API and we email it from OUR mailbox.
 *
 *  Draft vs real: while the SUMIT account isn't configured for a real
 *  business it can only make DRAFTS — so we default to Draft. Once the
 *  business is set up there, set env SUMIT_LIVE=true to issue real
 *  documents. Fully fail-safe: if anything errors the caller ignores
 *  it (payment flow is never affected).
 * ────────────────────────────────────────────────────────────── */
const SUMIT_API_BASE = 'https://api.sumit.co.il'

function sumitConfigured(): boolean {
  return Boolean(process.env.SUMIT_COMPANY_ID && process.env.SUMIT_API_KEY)
}

/** Master ON/OFF switch for automatic SUMIT receipts, toggled from the
 *  admin Receipts tab and stored in appConfig/global.receiptsEnabled.
 *  DEFAULT OFF: when off we never call SUMIT and send them no customer
 *  data at all — the whole receipts pipeline is bypassed. Turning it on
 *  restores the exact behaviour that was here before. This lets the
 *  operator run on the "עסקת אקראי" model (report VAT manually) without
 *  any data leaving to a third party. */
async function receiptsEnabled(): Promise<boolean> {
  try {
    const snap = await getDb().collection('appConfig').doc('global').get()
    return (
      snap.exists &&
      (snap.data() as { receiptsEnabled?: boolean }).receiptsEnabled === true
    )
  } catch {
    return false
  }
}

/** The current statutory Israeli VAT rate. Single source of truth for
 *  "auto" mode — update this one constant if the law changes. */
const CURRENT_IL_VAT_PERCENT = 18

/** VAT rate (percent) used by the casual-transaction report + revenue.
 *  Two modes (appConfig/global):
 *    - AUTO (default, vatAuto !== false): always the current statutory
 *      Israeli rate, so it stays correct without the operator touching
 *      anything.
 *    - MANUAL (vatAuto === false): the admin-set vatRate. */
async function casualVatRatePercent(): Promise<number> {
  try {
    const snap = await getDb().collection('appConfig').doc('global').get()
    const d = (snap.exists ? snap.data() : {}) as {
      vatRate?: number
      vatAuto?: boolean
    }
    if (d.vatAuto !== false) return CURRENT_IL_VAT_PERCENT
    return typeof d.vatRate === 'number' && d.vatRate > 0 && d.vatRate < 100
      ? d.vatRate
      : CURRENT_IL_VAT_PERCENT
  } catch {
    return CURRENT_IL_VAT_PERCENT
  }
}

type Provider = 'paypal' | 'payme'
/** Which company took a charge. Every PayMe id is recognisable (PM-…, SALE…),
 *  so this also holds for charges recorded before anyone asked. */
function providerOf(c: { subscriptionId?: string | null; saleId?: string | null; eventId?: string }): Provider {
  return isPaymeSub(c.subscriptionId) || isPaymeSale(c.saleId || '') || (c.eventId || '').startsWith('PM-')
    ? 'payme'
    : 'paypal'
}

/** What the companies take, VAT not included. PayMe: the agreement signed in
 *  December 2026 (appendix A). PayPal: its Israeli price list, 13.10.2026.
 *  The fee of a charge itself is never computed from here — it is what the
 *  company reported for that charge. Only refunds and disputes, which neither
 *  of them reports, are. PayPal says it keeps the original fee on a refund;
 *  PayMe's agreement doesn't say, so the same is assumed for it. */
const PROVIDER_RATES: Record<Provider, { percent: number; fixed: number; abroad: string; refund: number; dispute: number; note: string }> = {
  paypal: {
    percent: 3.4,
    fixed: 1.2,
    abroad: 'עוד 1% עד 2% ללקוח מחו״ל',
    refund: 0,
    dispute: 30,
    note: '',
  },
  payme: {
    percent: 1.2,
    fixed: 1,
    abroad: '3.25% לכרטיס מחו״ל, ועוד 0.7% לאמריקן אקספרס ודיינרס',
    refund: 3.9,
    dispute: 35,
    note: 'בחודש עם פעילות של 500 ₪ ומעלה יש השלמה לעמלת מינימום של 49 ₪. משיכה לבנק עולה 14.90 ₪ אם נמשכו באותו חודש פחות מ־5,000 ₪. הסכומים האלה ברמת החשבון, ולכן הם לא בתוך החישוב כאן.',
  },
}
const FEE_VAT = 1 + CURRENT_IL_VAT_PERCENT / 100
/** The company's own charge for giving money back (₪, VAT included). */
function refundCost(provider: Provider, currency: string, dispute: boolean): number {
  if (currency.toUpperCase() !== 'ILS') return 0
  return round2(PROVIDER_RATES[provider][dispute ? 'dispute' : 'refund'] * FEE_VAT)
}

/** Break a single charge into what the customer paid (after refunds) / VAT /
 *  the payment company's fees / what is left.
 *  - VAT applies only to domestic (ILS) sales; foreign-currency charges
 *    are treated as zero-rated export. When SUMIT receipts are ON, VAT
 *    is handled through that pipeline, so it is NOT deducted from the
 *    owner's take here (only in the עסקת אקראי mode, receipts OFF).
 *  - net = gross − fees − VAT: the money actually kept. A refunded charge
 *    leaves a small loss, because the fees are not given back.
 *  - base = net, but never below zero: what a partner's percentage is taken
 *    from. A partner is never paid a % of money that went to the payment
 *    company or to the state, and never owes money for a refund. */
function chargeNetBreakdown(c: MergedCharge, vatPercent: number, receiptsOn: boolean) {
  const gross = c.gross
  const fee = round2(c.fee + c.refundCost)
  const r = vatPercent / 100
  const vat = !receiptsOn && c.currency === 'ILS' && r > 0 ? gross - gross / (1 + r) : 0
  const net = gross - fee - vat
  return { gross, vat, fee, net, base: Math.max(0, net) }
}

/** What a partner earns from one charge — the only place that decides it, so
 *  the income tab, the partners tab, the exports and the partner's own page
 *  always agree. A fixed amount follows a refund by the same proportion. */
function partnerEarning(
  p: Pick<ReferralPartnerDoc, 'commissionType' | 'commissionValue' | 'commissionCurrency' | 'commissionFirstOnly'> | undefined,
  c: MergedCharge,
  base: number,
): RevMoney {
  const value = p?.commissionValue || 0
  if (!p?.commissionType || !(value > 0)) return {}
  if (p.commissionFirstOnly === true && c.kind !== 'initial') return {}
  if (p.commissionType === 'percent') return { [c.currency]: (base * value) / 100 }
  return { [(p.commissionCurrency || 'ILS').toUpperCase()]: (value * c.gross) / c.charged }
}

type ProviderSums = Record<Provider, { count: number; charged: RevMoney; fee: RevMoney }>
const noSums = (): ProviderSums => ({ paypal: { count: 0, charged: {}, fee: {} }, payme: { count: 0, charged: {}, fee: {} } })
function addSums(to: ProviderSums, c: MergedCharge, fee: number) {
  to[c.provider].count++
  revAdd(to[c.provider].charged, c.currency, c.charged)
  revAdd(to[c.provider].fee, c.currency, fee)
}

/** One charge as the admin's lists show it. */
const adminCharge = (c: MergedCharge, b: ReturnType<typeof chargeNetBreakdown>, partner: string, payout: RevMoney) => ({
  id: c.eventId,
  at: c.at,
  email: c.email,
  provider: c.provider,
  kind: c.kind,
  currency: c.currency,
  charged: c.charged,
  refunded: c.refunded,
  refundedAt: c.refundedAt,
  disputed: c.disputed,
  fee: b.fee,
  net: b.net,
  partner,
  payout,
})

/** Append a charge to the durable `casualLedger` collection — the
 *  permanent, key-independent tax ledger behind the עסקת אקראי report.
 *  Because it lives in its own collection (not inside the key), a
 *  deleted/expired key never erases its charges, so past-month reports
 *  stay reproducible "no matter what". Idempotent: keyed by the charge
 *  id (same id as the matching billingHistory eventId), so a webhook
 *  retry can't double-count. Best-effort — never throws into the
 *  payment flow. */
async function recordCasualCharge(args: {
  id: string
  at: string
  email: string
  name?: string
  amount: number
  currency: string
  fee?: number
  /** PayPal's id of the payment itself — finds the charge a refund belongs to. */
  saleId?: string | null
  subscriptionId?: string | null
  kind: 'initial' | 'renewal'
  /** Partner code this charge is attributed to. Stored on the ledger so
   *  commission survives even after the key is cancelled/deleted. */
  referredBy?: string | null
}): Promise<void> {
  try {
    if (!args.id || !(args.amount > 0)) return
    await getDb()
      .collection('casualLedger')
      .doc(args.id)
      .set(
        {
          eventId: args.id,
          at: args.at || new Date().toISOString(),
          email: args.email || '',
          name: args.name || '',
          amount: args.amount,
          currency: (args.currency || 'ILS').toUpperCase(),
          fee: typeof args.fee === 'number' ? args.fee : 0,
          ...(args.saleId ? { saleId: args.saleId } : {}),
          subscriptionId: args.subscriptionId || null,
          kind: args.kind,
          referredBy: args.referredBy || null,
        },
        { merge: true },
      )
  } catch (err) {
    console.warn('[casualLedger] write failed (ignored):', err)
  }
}

/** A single charge, normalised from the durable `casualLedger` (source
 *  of truth) unioned with any charge still living only in a key's
 *  `billingHistory`. Deduped by eventId — the ledger wins because it
 *  survives key cancellation/deletion. This is what the revenue and
 *  referral reports aggregate, so the numbers reflect money that
 *  ACTUALLY came in, regardless of whether the subscription is still
 *  active (a cancelled/deleted key must not erase past revenue or the
 *  commission a partner already earned). */
interface MergedCharge {
  eventId: string
  at: string
  email: string
  name: string
  currency: string
  /** what the customer was charged, before any refund */
  charged: number
  /** what is left of it after refunds (0 = all of it went back) */
  gross: number
  refunded: number
  /** the last refund, and whether the bank or the company forced it */
  refundedAt: string
  disputed: boolean
  provider: Provider
  /** the payment company's fee for the charge */
  fee: number
  /** what giving the money back cost */
  refundCost: number
  referredBy: string
  subscriptionId: string
  /** 'initial' = the first payment (activation); 'renewal' = a recurring
   *  charge. Used by the "first purchase only" commission rule. */
  kind: 'initial' | 'renewal'
}

async function loadAllChargesMerged(): Promise<MergedCharge[]> {
  const db = getDb()
  const [ledgerSnap, keysSnap] = await Promise.all([
    db.collection('casualLedger').get(),
    db.collection('productKeys').get(),
  ])
  const byId = new Map<string, MergedCharge>()
  // Ledger entries (by id) that arrived WITHOUT a referredBy. If we later
  // recover one (from a live key or the buyer's account), we write it back
  // to the ledger doc so the attribution becomes permanent — see step 5.
  const ledgerMissingRef = new Set<string>()

  // 1) Durable ledger first — the canonical record of money charged.
  for (const doc of ledgerSnap.docs) {
    const d = doc.data() as {
      eventId?: string
      at?: string
      email?: string
      name?: string
      amount?: number
      currency?: string
      fee?: number
      referredBy?: string
      subscriptionId?: string
      kind?: string
      saleId?: string
      refundedAmount?: number
      refunds?: Array<{ at?: string; cost?: number; dispute?: boolean }>
    }
    // Money that went back to the customer isn't revenue: a refunded charge
    // counts only for what was kept, so revenue, VAT and partner commission
    // all follow it. One refunded in full stays, at 0 — everyone sees that it
    // was returned, and its fee was still paid.
    const charged = typeof d.amount === 'number' ? d.amount : 0
    const refunded = Math.min(charged, typeof d.refundedAmount === 'number' && d.refundedAmount > 0 ? round2(d.refundedAmount) : 0)
    const refunds = Array.isArray(d.refunds) ? d.refunds : []
    const id = d.eventId || doc.id
    if (!(charged > 0) || !d.at) continue
    byId.set(id, {
      eventId: id,
      at: d.at,
      email: (d.email || '').trim(),
      name: (d.name || '').trim(),
      currency: (d.currency || 'ILS').toUpperCase(),
      charged,
      gross: round2(charged - refunded),
      refunded,
      refundedAt: refunds.reduce((m, r) => ((r.at || '') > m ? r.at! : m), ''),
      disputed: refunds.some((r) => r.dispute === true),
      provider: providerOf({ ...d, eventId: id }),
      fee: typeof d.fee === 'number' && d.fee > 0 ? d.fee : 0,
      refundCost: round2(refunds.reduce((sum, r) => sum + (r.cost || 0), 0)),
      referredBy: typeof d.referredBy === 'string' ? d.referredBy : '',
      subscriptionId: typeof d.subscriptionId === 'string' ? d.subscriptionId : '',
      kind:
        d.kind === 'initial' || d.kind === 'renewal'
          ? d.kind
          : id.startsWith('initial-')
            ? 'initial'
            : 'renewal',
    })
    if (!(typeof d.referredBy === 'string' && d.referredBy)) {
      ledgerMissingRef.add(id)
    }
  }

  // 2) Live keys — recover attribution for ledger rows that predate the
  //    referredBy stamp, and fold in any charge that only exists in a
  //    key's billingHistory (pre-ledger history). nonPaidGrant (comp)
  //    keys never represent real money, so skip them.
  const subToRef = new Map<string, string>()
  for (const doc of keysSnap.docs) {
    const kd = doc.data() as {
      nonPaidGrant?: boolean
      referredBy?: string
      subscriptionId?: string
      buyerEmail?: string
      redeemedByEmail?: string
      buyerName?: string
      billingHistory?: Array<{
        at?: string
        amount?: number
        currency?: string
        fee?: number
        eventId?: string
        saleId?: string
      }>
    }
    if (kd.nonPaidGrant) continue
    const ref = typeof kd.referredBy === 'string' ? kd.referredBy : ''
    if (kd.subscriptionId && ref) subToRef.set(kd.subscriptionId, ref)
    const email = (kd.buyerEmail || kd.redeemedByEmail || '').trim()
    const name = (kd.buyerName || '').trim()
    const hist = Array.isArray(kd.billingHistory) ? kd.billingHistory : []
    for (const h of hist) {
      const gross = typeof h.amount === 'number' ? h.amount : 0
      if (!(gross > 0) || !h.at) continue
      const id = h.eventId || `${doc.id}:${h.at}:${gross}`
      const existing = byId.get(id)
      if (existing) {
        if (!existing.referredBy && ref) existing.referredBy = ref
        if (!existing.email && email) existing.email = email
        if (!existing.name && name) existing.name = name
        if (!existing.subscriptionId && kd.subscriptionId)
          existing.subscriptionId = kd.subscriptionId
      } else {
        byId.set(id, {
          eventId: id,
          at: h.at,
          email,
          name,
          currency: (h.currency || 'ILS').toUpperCase(),
          charged: gross,
          gross,
          refunded: 0,
          refundedAt: '',
          disputed: false,
          provider: providerOf({ subscriptionId: kd.subscriptionId, saleId: h.saleId, eventId: id }),
          fee: typeof h.fee === 'number' && h.fee > 0 ? h.fee : 0,
          refundCost: 0,
          referredBy: ref,
          subscriptionId: kd.subscriptionId || '',
          kind: id.startsWith('initial-') ? 'initial' : 'renewal',
        })
      }
    }
  }

  // 3) Backfill attribution for ledger-only charges whose key still
  //    exists (cancelled but not deleted) via the subscriptionId map.
  for (const c of byId.values()) {
    if (!c.referredBy && c.subscriptionId && subToRef.has(c.subscriptionId)) {
      c.referredBy = subToRef.get(c.subscriptionId) || ''
    }
  }

  // 4) Last-resort attribution recovery for OLD charges (recorded before
  //    the ledger carried referredBy) whose KEY is gone: the buyer's
  //    user account still carries the referral stamp from signup. Map
  //    the charge's email → users.referredBy. Only query the emails we
  //    still couldn't attribute, in `in`-chunks of 30.
  const needEmails = [
    ...new Set(
      [...byId.values()]
        .filter((c) => !c.referredBy && c.email)
        .map((c) => c.email.toLowerCase()),
    ),
  ]
  if (needEmails.length > 0) {
    const emailToRef = new Map<string, string>()
    for (let i = 0; i < needEmails.length; i += 30) {
      const chunk = needEmails.slice(i, i + 30)
      try {
        const snap = await db
          .collection('users')
          .where('email', 'in', chunk)
          .get()
        for (const u of snap.docs) {
          const ud = u.data() as { email?: string; referredBy?: string }
          if (ud.email && typeof ud.referredBy === 'string' && ud.referredBy)
            emailToRef.set(ud.email.toLowerCase(), ud.referredBy)
        }
      } catch (err) {
        console.warn('[loadAllChargesMerged] user email lookup failed:', err)
      }
    }
    if (emailToRef.size > 0) {
      for (const c of byId.values()) {
        if (!c.referredBy && c.email) {
          const ref = emailToRef.get(c.email.toLowerCase())
          if (ref) c.referredBy = ref
        }
      }
    }
  }

  // 5) DURABILITY — persist recovered attribution back to the ledger.
  //    A ledger charge that originally had no referredBy but which we
  //    just recovered (from the still-live key in step 3, or the buyer's
  //    account in step 4) gets the attribution WRITTEN BACK to its
  //    casualLedger doc. This is the fix for the "partner sale showed up
  //    then vanished" bug: once a key is deleted (cancellation cleanup)
  //    the subscriptionId→key recovery would fail forever, silently
  //    dropping the partner's commission. Writing it back makes the
  //    attribution permanent. Only ADDS referredBy (merge) — never
  //    changes or clears an existing one. Self-healing: once written,
  //    later loads find it already set and skip the write entirely, so
  //    this is a one-time cost that converges to zero.
  const toPersist: { id: string; referredBy: string }[] = []
  for (const id of ledgerMissingRef) {
    const c = byId.get(id)
    if (c && c.referredBy) toPersist.push({ id, referredBy: c.referredBy })
  }
  if (toPersist.length > 0) {
    try {
      for (let i = 0; i < toPersist.length; i += 400) {
        const batch = db.batch()
        for (const t of toPersist.slice(i, i + 400)) {
          batch.set(
            db.collection('casualLedger').doc(t.id),
            { referredBy: t.referredBy },
            { merge: true },
          )
        }
        await batch.commit()
      }
    } catch (err) {
      console.warn(
        '[loadAllChargesMerged] referredBy persist-back failed (non-fatal):',
        err,
      )
    }
  }

  return [...byId.values()]
}

type SumitAnswer = {
  ok: boolean
  documentId?: number
  documentNumber?: number | string | null
  url?: string
  raw?: unknown
  error?: string
  /** no clear answer: the document may exist all the same */
  unclear?: boolean
}
async function sumitCall(path: string, body: object): Promise<SumitAnswer & { data: Record<string, unknown> }> {
  try {
    const r = await fetch(`${SUMIT_API_BASE}/accounting/documents/${path}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Credentials: { CompanyID: Number(process.env.SUMIT_COMPANY_ID), APIKey: process.env.SUMIT_API_KEY },
        ...body,
      }),
      signal: AbortSignal.timeout(20_000),
    })
    const json = (await r.json().catch(() => null)) as {
      Status?: number | string
      UserErrorMessage?: string
      TechnicalErrorDetails?: string
      Data?: Record<string, unknown>
    } | null
    const data = json?.Data || {}
    if (r.ok && json && (json.Status === 0 || String(json.Status).startsWith('Success'))) {
      return {
        ok: true,
        data,
        raw: json,
        documentId: Number(data.DocumentID) || undefined,
        documentNumber: (data.DocumentNumber as number | undefined) ?? null,
        url: typeof data.DocumentDownloadURL === 'string' ? data.DocumentDownloadURL : undefined,
      }
    }
    return {
      ok: false,
      data,
      raw: json,
      error: json?.UserErrorMessage || json?.TechnicalErrorDetails || `HTTP ${r.status}`,
      // 1 = refused by a business rule, so nothing was made.
      unclear: !(json?.Status === 1 || String(json?.Status).startsWith('BusinessError')),
    }
  } catch (err) {
    return { ok: false, data: {}, error: err instanceof Error ? err.message : 'no answer', unclear: true }
  }
}

/** A receipt, or — with `credits` — the credit document for money that went
 *  back on one. SUMIT makes a new document on every call. */
async function sumitDocument(args: {
  /** ours, printed on the document; how it's found again (findSumitDocument) */
  reference: string
  name: string
  email: string
  description: string
  amount: number
  currency: string
  provider: Provider
  draft: boolean
  credits?: { documentId: number; amount: number }
}): Promise<SumitAnswer> {
  if (args.currency !== 'ILS') return { ok: false, error: `מטבע שלא מוגדר לקבלות: ${args.currency}` }
  // All of it went back: SUMIT's own cancellation (only for final documents).
  if (args.credits && !args.draft && Math.abs(args.credits.amount - args.amount) < 0.01) {
    return sumitCall('cancel', { DocumentID: args.credits.documentId, Description: `${args.description} · ${args.reference}` })
  }
  // עוסק פטור / זעיר may only issue a קבלה. SUMIT_DOC_TYPE switches to
  // חשבונית מס קבלה for an עוסק מורשה.
  const type = /invoice/i.test(process.env.SUMIT_DOC_TYPE || '') ? 'InvoiceAndReceipt' : 'Receipt'
  // No SendByEmail: the document goes out from our own mailbox.
  return sumitCall('create', {
    Details: {
      IsDraft: args.draft,
      Type: args.credits ? `Credit${type}` : type,
      Customer: { Name: args.name || args.email, EmailAddress: args.email },
      Description: args.description,
      ExternalReference: args.reference,
    },
    Items: [
      {
        Quantity: 1,
        UnitPrice: args.amount,
        Description: args.description,
        Item: { Name: args.description, Price: args.amount },
      },
    ],
    Payments: [
      {
        Amount: args.amount,
        Details_Other: args.provider === 'payme' ? { Type: 'PayMe', Description: 'כרטיס אשראי, PayMe' } : { Type: 'PayPal', Description: 'PayPal' },
      },
    ],
    VATIncluded: true,
    ...(args.credits ? { OriginalDocumentID: args.credits.documentId } : {}),
  })
}

/** The document an earlier try may have made without us getting the answer. */
async function findSumitDocument(reference: string, since: string): Promise<SumitAnswer | null> {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  for (let start = 0; start < 2000; start += 200) {
    const r = await sumitCall('list', {
      DateFrom: day(Date.parse(since) - DAY_MS),
      DateTo: day(Date.now() + DAY_MS),
      IncludeDrafts: true,
      Paging: { StartIndex: start, PageSize: 200 },
    })
    if (!r.ok) throw new Error(r.error || 'SUMIT list failed')
    const docs = (r.data.Documents || []) as Array<Record<string, unknown>>
    const hit = docs.find((x) => x.ExternalReference === reference || String(x.Description || '').endsWith(reference))
    if (hit) {
      return {
        ok: true,
        documentId: Number(hit.DocumentID),
        documentNumber: (hit.DocumentNumber as number | undefined) ?? null,
        url: typeof hit.DocumentDownloadURL === 'string' ? hit.DocumentDownloadURL : undefined,
      }
    }
    if (!r.data.HasNextPage) return null
  }
  throw new Error('too many SUMIT documents to look through')
}

/** Email the SUMIT receipt to the customer from OUR mailbox. The
 *  document is the legal receipt SUMIT issued; we're just the
 *  delivery channel. Best-effort. */
async function sendReceiptEmail(args: {
  to: string
  url: string
  amount: number
  currency: string
  description: string
  draft: boolean
  /** the document says that money went back */
  credit?: boolean
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const sym = args.currency === 'USD' ? '$' : '₪'
  const draftNote = args.draft
    ? `<p style="font-size:11px;margin:0 0 14px;color:#8B8170;">[מסמך טיוטה · לבדיקה בלבד]</p>`
    : ''

  // Try to fetch the actual receipt PDF and attach it, so the customer
  // gets the real document in OUR email — not a link to SUMIT's portal.
  // SUMIT serves a finalized document's PDF from the download URL; a
  // DRAFT has no official PDF (the URL returns the portal HTML), so we
  // fall back to a link in that case.
  const doc = args.credit ? 'מסמך הזיכוי' : 'מסמך הקבלה'
  let pdf: Buffer | null = null
  try {
    const r = await fetch(args.url)
    const ct = (r.headers.get('content-type') || '').toLowerCase()
    const buf = Buffer.from(await r.arrayBuffer())
    const looksPdf = ct.includes('pdf') || buf.subarray(0, 5).toString('latin1') === '%PDF-'
    if (r.ok && looksPdf && buf.length > 0) pdf = buf
  } catch {
    /* fall back to link */
  }

  const ctaHtml = pdf
    ? `<p style="font-size:13px;line-height:1.7;margin:0 0 8px;color:#C9BFA8;">${doc} מצורף למייל זה כקובץ PDF.</p>`
    : `<table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:18px 0 24px;">
        <tr><td align="center">
          <a href="${args.url}" target="_blank" style="display:inline-block;padding:14px 36px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:15px;">צפייה והורדה</a>
        </td></tr>
      </table>`

  const html = renderEmail({
    heading: args.credit ? 'זיכוי על החזר כספי' : 'הקבלה שלך 🧾',
    contentHtml: `
      ${draftNote}
      <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
        ${args.credit ? 'החזרנו לך כסף על' : 'תודה על התשלום. הקבלה הרשמית עבור'} ${args.description}: <strong dir="ltr">${args.amount} ${sym}</strong>.
      </p>
      ${ctaHtml}
      <p style="font-size:11px;margin:0;color:#5C5444;">המסמך הופק דרך מערכת SUMIT.</p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: args.credit ? 'זיכוי על החזר כספי · פריימליין' : 'הקבלה שלך · פריימליין',
    html,
    attachments: pdf
      ? [{ filename: args.credit ? 'זיכוי.pdf' : 'קבלה.pdf', content: pdf, contentType: 'application/pdf' }]
      : undefined,
  })
}

/** Hebrew one-line commission description for partner emails — includes
 *  whether the commission is on every charge or the first purchase only,
 *  for full transparency with the partner. */
function commissionLabelHe(
  type: 'percent' | 'fixed' | null | undefined,
  value: number | null | undefined,
  currency: string | null | undefined,
  firstOnly: boolean,
): string {
  if (!type || !value) return 'ההסכם ייקבע בהמשך'
  const scope = firstOnly ? 'על קנייה ראשונה בלבד' : 'על כל קנייה / חידוש'
  return type === 'percent'
    ? `${value}% ${scope}`
    : `${value} ${(currency || 'ILS').toUpperCase()} ${scope}`
}

/** Welcome email for a newly-set-up partner: the dashboard link, their
 *  login email, the TEMPORARY password, their referral link + agreement,
 *  and a note that on first login they must change the password and
 *  accept the partnership terms. */
async function sendPartnerWelcomeEmail(args: {
  to: string
  name: string
  code: string
  password: string
  commissionLabel: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const dashUrl = `${REFERRAL_LINK_BASE}/partner`
  const refLink = `${REFERRAL_LINK_BASE}/?ref=${encodeURIComponent(args.code)}`
  const esc = (s: string) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const row = (label: string, value: string) =>
    `<tr><td style="padding:6px 0;color:#8B8170;font-size:12px;">${label}</td><td style="padding:6px 0;color:#F5EFE6;font-size:13px;font-weight:600;" dir="ltr" align="left">${value}</td></tr>`
  const html = renderEmail({
    heading: 'ברוכים הבאים לתוכנית השותפים 🤝',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
        שלום ${esc(args.name)}, צירפנו אתכם כשותפים של <strong>פריימליין</strong>.
      </p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 16px;border-top:1px solid #2a2520;border-bottom:1px solid #2a2520;">
        ${row('קוד שותף', esc(args.code))}
        ${row('קישור ההפניה שלכם', esc(refLink))}
        ${row('ההסכם', esc(args.commissionLabel))}
      </table>
      <p style="font-size:13px;line-height:1.7;margin:0 0 8px;color:#C9BFA8;"><strong>פרטי הכניסה לדשבורד:</strong></p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 16px;border-top:1px solid #2a2520;border-bottom:1px solid #2a2520;">
        ${row('כתובת הדשבורד', esc(dashUrl))}
        ${row('אימייל', esc(args.to))}
        ${row('סיסמה זמנית', esc(args.password))}
      </table>
      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:18px 0 22px;">
        <tr><td align="center">
          <a href="${dashUrl}" target="_blank" style="display:inline-block;padding:14px 36px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:15px;">כניסה לדשבורד השותפים</a>
        </td></tr>
      </table>
      <p style="font-size:12px;line-height:1.7;margin:0;color:#8B8170;">
        בכניסה הראשונה תתבקשו להחליף את הסיסמה הזמנית בסיסמה קבועה משלכם,
        ולאשר את תקנון השותפות. שמרו על פרטי הכניסה בסוד.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: 'הצטרפתם כשותפים · פריימליין',
    html,
  })
}

/** Notify a partner when the admin changes their commission terms —
 *  shows the BEFORE and AFTER so the change is fully transparent. */
async function sendPartnerCommissionChangeEmail(args: {
  to: string
  name: string
  oldLabel: string
  newLabel: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const esc = (s: string) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const dashUrl = `${REFERRAL_LINK_BASE}/partner`
  const row = (label: string, value: string, strike: boolean) =>
    `<tr><td style="padding:6px 0;color:#8B8170;font-size:12px;">${label}</td><td style="padding:6px 0;color:${strike ? '#8B8170' : '#F5EFE6'};font-size:13px;font-weight:600;${strike ? 'text-decoration:line-through;' : ''}">${esc(value)}</td></tr>`
  const html = renderEmail({
    heading: 'עודכן הסכם העמלה שלכם',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
        שלום ${esc(args.name)}, עדכנו את תנאי התגמול שלכם בתוכנית השותפים. הנה הפירוט:
      </p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 16px;border-top:1px solid #2a2520;border-bottom:1px solid #2a2520;">
        ${row('הסכם קודם', args.oldLabel, true)}
        ${row('הסכם חדש', args.newLabel, false)}
      </table>
      <p style="font-size:13px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
        התנאים החדשים חלים מעכשיו. כל הנתונים והרווחים שצברתם עד כה נשמרים במלואם בדשבורד.
      </p>
      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:6px 0 18px;">
        <tr><td align="center">
          <a href="${dashUrl}" target="_blank" style="display:inline-block;padding:12px 32px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:14px;">לדשבורד השותפים</a>
        </td></tr>
      </table>
      <p style="font-size:12px;line-height:1.7;margin:0;color:#8B8170;">
        אם יש שאלה לגבי השינוי, השיבו למייל הזה ונשמח להבהיר.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: 'עודכן הסכם העמלה שלכם · פריימליין',
    html,
  })
}

/* ── Receipts: one per charge, one credit document per refund ──
 *  Whatever the payment company, a charge first leaves a note in `receipts`
 *  (document id = the sale's / the refund's id, so an event that comes twice
 *  can't make two), and runReceipt then has SUMIT make it and mails it. What
 *  didn't work is tried again by the daily run. Nothing is noted while the
 *  owner's switch is off, and nothing is sent. */
type ReceiptDoc = {
  kind: 'receipt' | 'credit'
  state: 'waiting' | 'unsent' | 'issued'
  at: string
  email: string
  name: string
  amount: number
  currency: string
  description: string
  provider: Provider
  subscriptionId: string | null
  /** credit: the sale whose receipt it credits */
  creditOf?: string
  /** SUMIT was asked and never clearly answered */
  askedAt?: string | null
  documentId?: number | null
  documentNumber?: number | string | null
  url?: string
  draft?: boolean
  error?: string | null
  alertedAt?: string
}
type ReceiptArgs = {
  saleId: string
  subscriptionId: string
  email: string
  name: string
  amount: number
  currency: string
  description: string
}
const receiptRef = (id: string) => getDb().collection('receipts').doc(id)
const receiptText = (yearly?: boolean) => `פריימליין · מנוי${yearly === undefined ? '' : yearly ? ' שנתי' : ' חודשי'}`
const receiptsOn = async () => sumitConfigured() && (await receiptsEnabled())

async function noteReceipt(id: string, d: ReceiptDoc): Promise<void> {
  await receiptRef(id)
    .create(d)
    .catch(async (err: { code?: unknown }) => {
      if (err?.code === 6) return // noted before
      console.error('[receipts] could not note', id, err)
      await sendTelegramAlert(`⚠️ מסמך לא נרשם להפקה: ${d.email} · ${d.amount} ${d.currency}\nצריך להפיק אותו ידנית בסאמיט.\nעסקה: ${id}`)
    })
}

async function queueReceipt(a: ReceiptArgs): Promise<void> {
  if (!a.saleId || !a.email || !(a.amount > 0) || !(await receiptsOn())) return
  await noteReceipt(a.saleId, {
    kind: 'receipt',
    state: 'waiting',
    at: new Date().toISOString(),
    email: a.email,
    name: a.name,
    amount: a.amount,
    currency: (a.currency || 'ILS').toUpperCase(),
    description: a.description,
    provider: providerOf(a),
    subscriptionId: a.subscriptionId,
  })
}

/** Money went back on a sale that has a receipt. */
async function queueCredit(saleId: string, refundId: string, amount: number): Promise<void> {
  const r = (await receiptRef(saleId).get()).data() as ReceiptDoc | undefined
  if (!r || refundId === saleId) return
  await noteReceipt(refundId, {
    kind: 'credit',
    state: 'waiting',
    creditOf: saleId,
    at: new Date().toISOString(),
    email: r.email,
    name: r.name,
    amount: round2(amount),
    currency: r.currency,
    description: `החזר על ${r.description}`,
    provider: r.provider,
    subscriptionId: r.subscriptionId,
  })
}

const deliverReceipt = async (a: ReceiptArgs) => {
  await queueReceipt(a)
  return runReceipt(a.saleId)
}

/** Makes and mails what is noted under this id. Returns the document's
 *  address; never throws into the payment flow. */
async function runReceipt(id: string): Promise<string | undefined> {
  const ref = receiptRef(id)
  try {
    const noted = (await ref.get()).data() as ReceiptDoc | undefined
    if (!noted || !['waiting', 'unsent'].includes(noted.state) || !(await receiptsOn())) return noted?.url
    if (noted.creditOf) await runReceipt(noted.creditOf)
    return (await withDocLock(ref, 'lockAt', () => makeReceipt(id))) ?? undefined
  } catch (err) {
    console.error('[receipts]', id, err)
    return undefined
  }
}

async function makeReceipt(id: string): Promise<string | undefined> {
  const ref = receiptRef(id)
  const d = (await ref.get()).data() as ReceiptDoc
  // Finished by someone else while this one waited for its turn: mailing it again
  // would send the customer the same receipt twice.
  if (d.state === 'issued') return d.url
  const failed = async (error: string, more: Partial<ReceiptDoc> = {}) => {
    await ref.update({ error, ...more, ...(d.alertedAt ? {} : { alertedAt: new Date().toISOString() }) })
    if (!d.alertedAt) {
      await sendTelegramAlert(
        `⚠️ ${d.kind === 'credit' ? 'מסמך זיכוי' : 'קבלה'} ${d.state === 'unsent' || more.state === 'unsent' ? 'הופקה אבל לא נשלחה ללקוח' : 'לא הופקה'}: ${d.email} · ${d.amount} ${d.currency}\n${error}\nננסה שוב לבד פעם ביום.`,
      )
    }
  }
  if (d.state === 'waiting') {
    const original = d.creditOf ? ((await receiptRef(d.creditOf).get()).data() as ReceiptDoc | undefined) : undefined
    if (d.creditOf && !original?.documentId) {
      await failed('הקבלה המקורית עוד לא הופקה')
      return undefined
    }
    const draft = original ? original.draft === true : process.env.SUMIT_LIVE !== 'true'
    let r = d.askedAt ? await findSumitDocument(id, d.at) : null
    if (!r) {
      await ref.update({ askedAt: new Date().toISOString() })
      r = await sumitDocument({
        ...d,
        reference: id,
        draft,
        ...(original?.documentId ? { credits: { documentId: original.documentId, amount: original.amount } } : {}),
      })
    }
    if (!r.ok || !r.documentId) {
      console.error('[receipts] SUMIT:', id, r.error, r.raw)
      await failed(r.error || 'סאמיט לא החזירה מספר מסמך', r.ok || r.unclear ? {} : { askedAt: null })
      return undefined
    }
    Object.assign(d, { state: 'unsent', documentId: r.documentId, documentNumber: r.documentNumber ?? null, url: r.url || '', draft, error: null })
    await ref.update({ state: d.state, documentId: d.documentId, documentNumber: d.documentNumber, url: d.url, draft, error: null, askedAt: null })
  }
  try {
    await sendReceiptEmail({ ...d, to: d.email, url: d.url || '', draft: d.draft === true, credit: d.kind === 'credit' })
  } catch (err) {
    await failed(err instanceof Error ? err.message : 'המייל לא נשלח')
    return d.url
  }
  await ref.update({ state: 'issued', error: null })
  return d.url
}

/** Daily: what is still waiting to be made or mailed. */
async function issueWaitingReceipts(): Promise<number> {
  try {
    if (!(await receiptsOn())) return 0
    const open = (await getDb().collection('receipts').where('state', 'in', ['waiting', 'unsent']).limit(200).get()).docs.map((x) => x.id)
    const stopAt = Date.now() + 25_000
    let n = 0
    for (let id = open.shift(); id && Date.now() < stopAt; id = open.shift()) {
      await runReceipt(id)
      n++
    }
    return n
  } catch (err) {
    console.error('[receipts] daily run failed:', err)
    return 0
  }
}

async function sendSubscriptionWelcomeEmail(args: {
  to: string
  key: string
  planLabel: string
  /** The buyer's actual tier (free/basic/pro/ultra). Names the plan in the
   *  heading / body / subject instead of a hardcoded "Pro". */
  tier?: string
  /** The RECURRING price — what auto-renews every cycle. */
  price: number
  /** What was actually charged NOW. Differs from `price` only for a
   *  "first period only" coupon (intro price < recurring). Omit/equal
   *  for everything else. */
  firstChargePrice?: number
  /** Applied coupon, if any — surfaced in the receipt block. */
  coupon?: { code: string; pct: number; duration: 'forever' | 'first' } | null
  currency: string
  nextBillingAt: Date
  subscriptionId: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const symbol =
    args.currency === 'ILS' ? '₪' : args.currency === 'USD' ? '$' : args.currency
  const nextDate = args.nextBillingAt.toLocaleDateString('he-IL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Jerusalem',
  })
  const couponCode = args.coupon
    ? args.coupon.code.replace(/[<>&]/g, '')
    : ''
  const isFirstPeriodCoupon = !!args.coupon && args.coupon.duration === 'first'
  // Did the buyer actually pay LESS now than the recurring price?
  const firstIsDiscounted =
    typeof args.firstChargePrice === 'number' &&
    args.firstChargePrice < args.price
  const tierName = tierLabelS(args.tier)
  const html = renderEmail({
    heading: `ברוך הבא ל-${tierName} 🎉`,
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
        המנוי שלך פעיל! מצורף מפתח ${tierName} לתוכנה <strong>פריימליין</strong>.
      </p>
      <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="font-size:11px;color:#8B8170;margin-bottom:8px;">מפתח המוצר</div>
        <div dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:22px;color:#D4A574;letter-spacing:0.08em;font-weight:700;">${args.key}</div>
      </div>
      <h3 style="font-size:14px;margin:24px 0 8px;color:#F5EFE6;font-weight:600;">פרטי המנוי</h3>
      <div style="font-size:13px;line-height:1.9;color:#C9BFA8;">
        <div>• מסלול: ${tierName}</div>
        <div>• תדירות חיוב: ${args.planLabel === 'שנה' ? 'שנתי' : 'חודשי'}</div>
        ${
          args.coupon && firstIsDiscounted
            ? `<div>• שולם עכשיו: <strong>${args.firstChargePrice} ${symbol}</strong> (קופון ${couponCode} · ${args.coupon.pct}% הנחה)</div>`
            : args.coupon
              ? `<div>• מחיר: ${args.price} ${symbol} (קופון ${couponCode} · ${args.coupon.pct}% הנחה)</div>`
              : `<div>• מחיר: ${args.price} ${symbol}</div>`
        }
        ${
          isFirstPeriodCoupon
            ? `<div style="color:#D4A574;">• מהחיוב הבא ואילך: <strong>${args.price} ${symbol}</strong> ל${args.planLabel} (המחיר המלא)</div>`
            : ``
        }
        <div>• חיוב הבא: ${nextDate}</div>
        <div>• מתחדש אוטומטית עד שתבטל</div>
        <div>• ניהול / ביטול: <a href="${WEBSITE_BASE}/account" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/account</a></div>
      </div>
      <p style="margin:24px 0 0;font-size:11px;color:#5C5444;">
        מנוי ID: <span dir="ltr">${args.subscriptionId}</span>
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: `המנוי שלך פעיל · פריימליין ${tierName}`,
    html,
  })
}

/**
 * Plan-switch confirmation email — sent when a buyer moves between
 * monthly ↔ yearly via the /account "שינוי תוכנית" flow. Different
 * from the generic welcome email because it has to address three
 * questions buyers will have:
 *
 *   1. "Was I double-charged?" — No, the old subscription was
 *      auto-cancelled. We say so explicitly.
 *   2. "Did I lose the days I already paid for?" — No, they
 *      carry forward as bonus on top of the new plan. We show the
 *      exact new expiry date so they can see it.
 *   3. "When will the new plan charge next?" — The new plan's
 *      first auto-renewal date (which is `now + planDays` per
 *      PayPal, NOT the key's expiry which has the bonus added).
 *
 * The buyer's key stays the same — they don't need to redeem
 * anything. We surface it anyway as a sanity check (some buyers
 * compare it to what they have inside the desktop app).
 */
async function sendPlanSwitchEmail(args: {
  to: string
  key: string
  oldPlanDays: number
  newPlanDays: number
  /** The key's expiry BEFORE the switch — used to compute the
   *  "carried forward" days. Null only for unusual cases where
   *  the previous key had no expiry stamp. */
  previousExpiresAt: Date | null
  /** The key's expiry AFTER the switch (= max(oldExpiry, now) +
   *  newPlanDays). This is what we show as "your access is valid
   *  until X". */
  newExpiresAt: Date
  price: number
  currency: string
  subscriptionId: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const symbol =
    args.currency === 'ILS' ? '₪' : args.currency === 'USD' ? '$' : args.currency

  const oldPlanLabel = args.oldPlanDays === 30 ? 'חודשי' : 'שנתי'
  const newPlanLabel = args.newPlanDays === 30 ? 'חודשי' : 'שנתי'
  const newPlanLabelLong =
    args.newPlanDays === 30 ? 'מסלול חודשי' : 'מסלול שנתי'
  const newCycleWord = args.newPlanDays === 30 ? 'חודש' : 'שנה'
  const isUpgrade = args.newPlanDays > args.oldPlanDays
  const titleEmoji = isUpgrade ? '⬆️' : '⬇️'

  // Carried-forward days = days that were left on the old plan
  // at switch time. Computed as (previousExpiresAt - now), clamped
  // to >=0 because a switch right after the old plan expired
  // shouldn't show negative days.
  const nowMs = Date.now()
  const carriedDays = args.previousExpiresAt
    ? Math.max(
        0,
        Math.ceil(
          (args.previousExpiresAt.getTime() - nowMs) / (24 * 60 * 60 * 1000),
        ),
      )
    : 0

  const newExpiresStr = args.newExpiresAt.toLocaleDateString('he-IL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Jerusalem',
  })
  // Next-charge date = now + newPlanDays. PayPal's recurring
  // cycle starts from the moment the new subscription activated,
  // not from when the key happens to expire (the key's date has
  // the carried-forward bonus baked in).
  const nextChargeDate = new Date(nowMs + args.newPlanDays * 86_400_000)
  const nextChargeStr = nextChargeDate.toLocaleDateString('he-IL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Jerusalem',
  })

  const html = renderEmail({
    heading: `${titleEmoji} עברת ל${newPlanLabelLong}`,
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 18px;color:#C9BFA8;">
        המעבר ממסלול <strong>${oldPlanLabel}</strong> ל<strong>${newPlanLabel}</strong> בוצע בהצלחה. הנה מה שקרה:
      </p>
      <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:18px;margin:0 0 22px;">
        <div style="font-size:13px;line-height:1.85;color:#C9BFA8;">
          <div style="margin-bottom:8px;">
            ✓ <strong>חויבת ב-${args.price} ${symbol}</strong> עבור המסלול ה${newPlanLabel}
          </div>
          <div style="margin-bottom:8px;">
            ✓ <strong>המנוי ה${oldPlanLabel} הקודם בוטל</strong> אוטומטית, לא תחויב עליו שוב
          </div>
          ${
            carriedDays > 0
              ? `<div style="margin-bottom:8px;">
                  ✓ <strong>${carriedDays} ימים</strong> שנותרו לך מהמסלול ה${oldPlanLabel} <strong>נשמרו כבונוס</strong>, נוספים על גבי ה${newCycleWord} החדש
                </div>`
              : ''
          }
        </div>
      </div>
      <h3 style="font-size:14px;margin:24px 0 8px;color:#F5EFE6;font-weight:600;">מה התוקף החדש?</h3>
      <div style="background:#2A211A;border:1px solid rgba(212,165,116,0.35);border-radius:8px;padding:16px;margin:0 0 22px;">
        <div style="font-size:11px;color:#8B8170;margin-bottom:6px;">הגישה תקפה עד</div>
        <div style="font-size:20px;color:#D4A574;font-weight:700;">${newExpiresStr}</div>
      </div>
      <h3 style="font-size:14px;margin:0 0 8px;color:#F5EFE6;font-weight:600;">חיוב הבא</h3>
      <div style="font-size:13px;line-height:1.85;margin:0 0 22px;color:#C9BFA8;">
        החיוב הבא יתבצע ב-<strong>${nextChargeStr}</strong>: ${args.price} ${symbol} עבור ה${newCycleWord} הבא. תוכל לבטל בכל עת מ-<a href="${WEBSITE_BASE}/account" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/account</a>.
      </div>
      <h3 style="font-size:14px;margin:0 0 8px;color:#F5EFE6;font-weight:600;">המפתח שלך</h3>
      <p style="font-size:12px;line-height:1.6;margin:0 0 10px;color:#8B8170;">
        אותו מפתח נשאר, אין צורך להזין משהו חדש בתוכנה.
      </p>
      <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:16px;margin:0 0 22px;">
        <div dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:18px;color:#D4A574;letter-spacing:0.08em;font-weight:700;">${args.key}</div>
      </div>
      <p style="margin:0;font-size:11px;color:#5C5444;">
        מנוי ID חדש: <span dir="ltr">${args.subscriptionId}</span>
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: `${titleEmoji} עברת ל${newPlanLabelLong} · פריימליין`,
    html,
  })
}

/**
 * Confirmation email sent the moment a user transitions from Free
 * → Pro — i.e. the moment a key gets bound to their account for
 * the first time. Two triggers in the codebase:
 *   - Webhook auto-redeem branch (this file) when a logged-in
 *     buyer completes the PayPal flow and the key is created
 *     already-redeemed.
 *   - Manual redemption via /api/keys/redeem (mirrored helper
 *     there) when the user pastes a guest-bought key inside the
 *     desktop app.
 *
 * Different from the welcome email: this one says "your account
 * IS NOW Pro", not "here's the key". Lets the user know the
 * activation actually worked end-to-end even if they didn't open
 * the inbox to fish out a key.
 */
async function sendProActivatedEmail(args: {
  to: string
  key: string
  validUntil: Date | null
  /** The buyer's actual tier — names the plan instead of a hardcoded "Pro". */
  tier?: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const tierName = tierLabelS(args.tier)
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
    : 'ללא תפוגה'
  const keyLast8 = args.key.length >= 8 ? args.key.slice(-8) : args.key
  const html = renderEmail({
    heading: `✓ החשבון שלך עכשיו ${tierName}`,
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
        המפתח הופעל בהצלחה, וכעת יש לך גישה מלאה לכל היכולות של מנוי ${tierName} בתוכנה <strong>פריימליין</strong>.
      </p>
      <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="display:flex;justify-content:space-between;font-size:13px;line-height:1.8;color:#C9BFA8;">
          <div>
            <div style="color:#8B8170;font-size:11px;margin-bottom:4px;">מפתח</div>
            <div dir="ltr" style="font-family:ui-monospace,'SF Mono',monospace;color:#D4A574;font-size:14px;font-weight:600;">…${keyLast8}</div>
          </div>
          <div style="text-align:left;">
            <div style="color:#8B8170;font-size:11px;margin-bottom:4px;">בתוקף עד</div>
            <div style="color:#F5EFE6;font-size:14px;font-weight:600;">${validUntilStr}</div>
          </div>
        </div>
      </div>
      <h3 style="font-size:14px;margin:24px 0 8px;color:#F5EFE6;font-weight:600;">מה אפשר עכשיו</h3>
      <div style="font-size:13px;line-height:1.9;color:#C9BFA8;">
        <div>• מיון אוטומטי + חוקי ניתוב מותאמים אישית</div>
        <div>• הורדה מסרטוני וידאו ב-MP3 / 1080p / 4K</div>
        <div>• המרת קבצים בין כל הפורמטים</div>
        <div>• דחיסת וידאו לגודל יעד</div>
        <div>• הצעות מחיר עם יועץ AI ופלט PDF</div>
        <div>• ניהול תשלומים והכנסות</div>
        <div>• עדכונים אוטומטיים ותמיכה מועדפת</div>
      </div>
      <p style="font-size:12px;line-height:1.7;margin:24px 0 0;color:#8B8170;">
        אפשר לראות את פרטי החשבון ולנהל את המנוי בכל עת ב-
        <a href="${WEBSITE_BASE}/account" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/account</a>.
      </p>
      <p style="font-size:11px;line-height:1.6;margin:14px 0 0;color:#5C5444;">
        בכל בעיה אפשר להשיב ישירות למייל הזה, וההודעה תגיע לתמיכה.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: `✓ החשבון שלך פעיל · פריימליין ${tierName}`,
    html,
  })
}

/**
 * Subscription cancellation confirmation email. Sent two places:
 *   - handleCancel (action=cancel) — user clicked "ביטול המנוי"
 *     on /account.
 *   - handleSubscriptionEnded webhook — user cancelled directly
 *     inside PayPal (e.g. from PayPal account settings) and the
 *     CANCELLED event fired our way.
 *
 * Doubles as the legally-required confirmation under Israeli
 * consumer-protection law sec. 14ט(ב) (acknowledgement of
 * cancellation within 3 business days). Sending immediately on
 * the same call beats that timer comfortably.
 *
 * Best-effort — a mail failure logs but doesn't reverse the
 * cancellation itself.
 */
async function sendCancellationEmail(args: {
  to: string
  validUntil: Date | null
  reason?: string | null
  cancelledFrom: 'account' | 'paypal-direct' | 'payme-direct' | 'admin'
  /** The cancelled subscription's tier — names the plan instead of "Pro". */
  tier?: string
  /** A prorated refund issued with the cancellation, or one the admin will
   *  issue by hand. Absent = no refund due (the paid period runs out). */
  refund?: { status: 'done'; amount: number; currency: string } | { status: 'manual' }
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const tierName = tierLabelS(args.tier)
  const refund = args.refund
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
    : '—'
  const sourceLine =
    args.cancelledFrom === 'account'
      ? 'הביטול בוצע מתוך דף החשבון באתר.'
      : args.cancelledFrom === 'admin'
        ? 'הביטול בוצע על ידי צוות התמיכה של פריימליין.'
        : args.cancelledFrom === 'payme-direct'
          ? 'הביטול בוצע דרך חברת הסליקה.'
          : 'הביטול בוצע ישירות מתוך חשבון PayPal שלך.'
  const html = renderEmail({
    heading: 'המנוי שלך בוטל',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
        קיבלנו את בקשת הביטול שלך למנוי <strong>פריימליין ${tierName}</strong>. ${sourceLine} לא תחויב שוב.
      </p>
      ${
        refund?.status === 'done'
          ? `<div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="font-size:11px;color:#8B8170;margin-bottom:6px;">החזר על החלק שלא נוצל</div>
        <div style="font-size:18px;color:#F5EFE6;font-weight:600;" dir="ltr">${refund.currency === 'ILS' ? '₪' : refund.currency + ' '}${refund.amount.toFixed(2)}</div>
        <div style="margin-top:10px;font-size:11px;line-height:1.6;color:#8B8170;">
          ההחזר נשלח לאמצעי התשלום שבו שילמת. בכרטיס אשראי הוא מופיע בדרך כלל תוך כמה ימי עסקים, ולפעמים רק בחיוב החודשי הבא. הגישה ל-${tierName} הסתיימה, והחשבון חזר למסלול החינמי.
        </div>
      </div>`
          : `<div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="font-size:11px;color:#8B8170;margin-bottom:6px;">הגישה ל-${tierName} תפעל עד</div>
        <div style="font-size:18px;color:#F5EFE6;font-weight:600;">${validUntilStr}</div>
        <div style="margin-top:10px;font-size:11px;line-height:1.6;color:#8B8170;">
          ${
            refund?.status === 'manual'
              ? 'את ההחזר על החלק שלא נוצל נחשב ונשלח אליך ידנית תוך שלושה ימי עסקים.'
              : 'קיבלת את התקופה ששילמת עליה במלואה. לאחר מכן החשבון יחזור לחינם.'
          }
        </div>
      </div>`
      }
      <p style="font-size:12px;line-height:1.7;margin:18px 0 0;color:#C9BFA8;">
        משנים את דעתכם? אפשר להירשם מחדש בכל עת ב-
        <a href="${WEBSITE_BASE}/buy" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/buy</a>.
      </p>
      <p style="font-size:11px;line-height:1.6;margin:14px 0 0;color:#5C5444;">
        בכל בעיה אפשר להשיב ישירות למייל הזה, וההודעה תגיע לתמיכה.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: 'אישור ביטול מנוי · פריימליין',
    html,
  })
}

/**
 * Payment-failed notification email. Sent from handlePaymentFailed
 * when PayPal's BILLING.SUBSCRIPTION.PAYMENT.FAILED webhook arrives.
 *
 * Goal: give the buyer time to update their card BEFORE PayPal
 * exhausts its retry schedule and suspends the subscription. PayPal
 * sends its own "payment failed" email too, but a branded one from
 * us is friendlier and links to /account so they can self-serve.
 *
 * We deliberately don't mention how many retries PayPal will run
 * (their schedule changes; we don't want to make a contractual
 * promise about it).
 */
async function sendPaymentFailedEmail(args: {
  to: string
  validUntil: Date | null
  subscriptionId: string
  /** The subscription's tier — names the plan instead of "Pro". */
  tier?: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const viaPayme = isPaymeSub(args.subscriptionId)
  const tierName = tierLabelS(args.tier)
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
    : '—'
  const html = renderEmail({
    heading: '⚠ התשלום שלך נכשל',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
        ניסינו לחייב את אמצעי התשלום שלך לחידוש המנוי ב<strong>פריימליין ${tierName}</strong>, אבל החיוב נדחה (כרטיס פג תוקף, יתרה לא מספיקה, או חסום).
      </p>
      <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="font-size:11px;color:#8B8170;margin-bottom:6px;">הגישה ל-${tierName} פעילה עד</div>
        <div style="font-size:18px;color:#F5EFE6;font-weight:600;">${validUntilStr}</div>
        <div style="margin-top:10px;font-size:11px;line-height:1.6;color:#8B8170;">
          ננסה לחייב שוב באופן אוטומטי בימים הקרובים. אם גם הניסיונות הבאים ייכשלו, המנוי ייעצר והגישה תיפסק.
        </div>
      </div>
      <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
        ${viaPayme ? 'כדי להמשיך ברצף, היכנסו לחשבון שלכם באתר ולחצו על חידוש המנוי. שם מזינים כרטיס אחר, והחיוב הקודם נעצר לבד:' : 'כדי להמשיך ברצף, עדכן את אמצעי התשלום ישירות ב-PayPal:'}
      </p>
      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:0 0 24px;">
        <tr><td align="center">
          <a href="${viaPayme ? `${WEBSITE_BASE}/account` : 'https://www.paypal.com/myaccount/autopay/'}" target="_blank" style="display:inline-block;padding:14px 36px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:15px;">${viaPayme ? 'תשלום בכרטיס אחר' : 'עדכון אמצעי תשלום ב-PayPal'}</a>
        </td></tr>
      </table>
      <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
        אפשר גם לראות את סטטוס המנוי ולנהל אותו דרך
        <a href="${WEBSITE_BASE}/account" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/account</a>.
      </p>
      <p style="font-size:11px;line-height:1.6;margin:18px 0 0;color:#5C5444;">
        בעיה? תשובה למייל הזה תגיע ישירות לתמיכה.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: '⚠ עדכון אמצעי תשלום נדרש · פריימליין',
    html,
  })
}

/**
 * Confirmation email for an AUTOMATIC subscription renewal — sent from
 * handleSaleCompleted when PayPal's recurring PAYMENT.SALE.COMPLETED
 * lands for an existing key (i.e. a renewal, not the first charge).
 * Reassures the buyer that the periodic charge went through and their
 * access was extended, so a silent card-charge never surprises them.
 * Best-effort; the renewal itself never depends on this.
 */
async function sendRenewalEmail(args: {
  to: string
  key: string
  planDays: number
  price: number
  currency: string
  newExpiresAt: Date
  subscriptionId: string
  /** The renewed subscription's tier — names the plan instead of "Pro". */
  tier?: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const tierName = tierLabelS(args.tier)
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const symbol =
    args.currency === 'ILS' ? '₪' : args.currency === 'USD' ? '$' : args.currency
  const isYearly = args.planDays >= 360
  const planLabel = isYearly ? 'שנתי' : 'חודשי'
  const cycleWord = isYearly ? 'שנה' : 'חודש'
  const newExpiresStr = args.newExpiresAt.toLocaleDateString('he-IL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Jerusalem',
  })
  const html = renderEmail({
    heading: '✓ המנוי שלך חודש',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 18px;color:#C9BFA8;">
        החיוב התקופתי עבור <strong>פריימליין ${tierName}</strong> בוצע בהצלחה, והמנוי ה${planLabel} שלך חודש אוטומטית. אין צורך לעשות דבר, הגישה ממשיכה ברצף מלא.
      </p>
      <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:18px;margin:0 0 22px;">
        <div style="font-size:13px;line-height:1.85;color:#C9BFA8;">
          <div style="margin-bottom:8px;">
            ✓ <strong>חויבת ב-${args.price} ${symbol}</strong> עבור ה${cycleWord} הקרוב
          </div>
          <div>
            ✓ <strong>המנוי ה${planLabel} חודש</strong>, הגישה נמשכת ללא הפסקה
          </div>
        </div>
      </div>
      <h3 style="font-size:14px;margin:24px 0 8px;color:#F5EFE6;font-weight:600;">הגישה תקפה עד</h3>
      <div style="background:#2A211A;border:1px solid rgba(212,165,116,0.35);border-radius:8px;padding:16px;margin:0 0 22px;">
        <div style="font-size:20px;color:#D4A574;font-weight:700;">${newExpiresStr}</div>
        <div style="margin-top:6px;font-size:11px;color:#8B8170;">החיוב ה${planLabel} הבא יתבצע אוטומטית בסמוך לתאריך זה.</div>
      </div>
      <h3 style="font-size:14px;margin:0 0 8px;color:#F5EFE6;font-weight:600;">המפתח שלך</h3>
      <p style="font-size:12px;line-height:1.6;margin:0 0 10px;color:#8B8170;">
        אותו מפתח נשאר, אין צורך להזין משהו חדש בתוכנה.
      </p>
      <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:16px;margin:0 0 22px;">
        <div dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:18px;color:#D4A574;letter-spacing:0.08em;font-weight:700;">${args.key}</div>
      </div>
      <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
        אפשר לנהל או לבטל את המנוי בכל עת מ-<a href="${WEBSITE_BASE}/account" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/account</a>.
      </p>
      <p style="margin:0;font-size:11px;color:#5C5444;">
        מנוי ID: <span dir="ltr">${args.subscriptionId}</span>
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    subject: `✓ המנוי ה${planLabel} שלך חודש · פריימליין`,
    html,
  })
}

/* ─────────────────────────────────────────────────────────────
 *  Signup verification flow (request-code / verify-code)
 *
 *  Replaces the old "create Firebase user immediately on signup"
 *  flow with a two-step email-code verification. The attacker
 *  can't register `victim@example.com` and impersonate them
 *  through the SSO / session endpoints if they can't read the
 *  verification email.
 *
 *  Flow:
 *    1. Desktop calls signup-request-code with {email}
 *       → backend generates 6-digit code, stores in
 *         emailVerifications/{email_sanitized} with 15-min TTL,
 *         sends email via Gmail SMTP.
 *    2. Desktop shows "enter code" UI to the user.
 *    3. Desktop calls signup-verify-code with {email, code, password}
 *       → backend validates code, creates Firebase Auth user via
 *         Admin SDK with emailVerified=true, deletes the code doc.
 *    4. Desktop signs in via the normal signInWithEmailAndPassword
 *       flow with the credentials the user just provided.
 *
 *  Security:
 *    - Codes are 6 random digits, single-use, 15-min TTL.
 *    - Code lookup is by email — there's no enumeration risk
 *      (the email is supplied by the same caller who got the code).
 *    - Attempts are rate-limited at 5/hour/email.
 *    - Codes are stored hashed (SHA-256) — leaking the
 *      emailVerifications collection doesn't reveal valid codes.
 * ───────────────────────────────────────────────────────────── */

function sanitizeEmailKey(email: string): string {
  return email.toLowerCase().trim().replace(/[^a-z0-9_-]/g, '_').slice(0, 100)
}

function hashCode(code: string, salt: string): string {
  return crypto
    .createHmac('sha256', salt)
    .update(code)
    .digest('hex')
}

async function handleSignupRequestCode(req: VercelRequest, res: VercelResponse) {
  const body = req.body as { email?: string }
  const email = (body.email || '').trim().toLowerCase()
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל לא תקינה' })
  }

  // Provider whitelist (defense-in-depth — the desktop client
  // checks this too, but a tampered client could bypass JS). Done
  // before rate-limit so legitimate users who picked a non-allowed
  // provider get the real reason instantly, instead of being
  // throttled into a generic 429 after a few attempts.
  if (!isAllowedEmailDomain(email)) {
    return res.status(400).json({
      ok: false,
      error: EMAIL_DOMAIN_REJECTION_MESSAGE,
    })
  }

  // Rate limit so an attacker can't spam Gmail SMTP quota or use
  // us as a free email-blast service. 5 codes per hour per email
  // is more than enough for a legit user who keeps mistyping their
  // address.
  const ip =
    (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ||
    'unknown'
  const allowed = await Promise.all([
    tryRateLimit(`signup-code_email_${sanitizeEmailKey(email)}`, 5, 60 * 60),
    tryRateLimit(`signup-code_ip_${ip.replace(/[^a-z0-9_.-]/gi, '_').slice(0, 60)}`, 30, 60 * 60),
  ])
  if (!allowed.every(Boolean)) {
    return res.status(429).json({
      ok: false,
      error: 'יותר מדי בקשות. נסה שוב מאוחר יותר.',
    })
  }

  if (await banOf({ email })) {
    return res.status(403).json({ ok: false, error: BLOCKED_TEXT })
  }

  // Reject if the email is already a registered Firebase user.
  // We DO leak existence here, but only to people who provide a
  // valid email — the rate limit above caps enumeration.
  try {
    const { getAuth } = await import('firebase-admin/auth')
    await getAuth(getFirebase()).getUserByEmail(email)
    return res
      .status(409)
      .json({ ok: false, error: 'כתובת המייל כבר רשומה. התחבר עם הסיסמה שלך.' })
  } catch (err) {
    // The Admin SDK throws auth/user-not-found here — which is the
    // happy path for signup. Any OTHER error (network etc.) should
    // bubble; we don't want to send a code if we couldn't verify
    // uniqueness.
    const code = (err as { code?: string }).code
    if (code !== 'auth/user-not-found') {
      console.error('[paypal/signup-request-code] getUserByEmail failed:', err)
      return res
        .status(500)
        .json({ ok: false, error: 'שירות לא זמין כרגע. נסה שוב.' })
    }
  }

  // Generate a 6-digit code. Math.random is fine here — the
  // keyspace is intentionally narrow (10^6) so the code is easy
  // for a human to type, and the brute-force defense is the
  // single-use + 15-min TTL combination, not entropy.
  const code = String(Math.floor(100000 + Math.random() * 900000))
  const codeId = sanitizeEmailKey(email)
  const ttlSecs = 15 * 60
  const expiresAt = Date.now() + ttlSecs * 1000
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  const codeHash = hashCode(code, salt)

  const db = getDb()
  await db
    .collection('emailVerifications')
    .doc(codeId)
    .set({
      email,
      codeHash,
      expiresAt,
      attempts: 0,
      createdAt: Date.now(),
    })

  // Send the code via Gmail SMTP — same path /api/capture and
  // /api/reset-password use, so the operator already has the env
  // vars set up.
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    return res
      .status(500)
      .json({ ok: false, error: 'שירות שליחת המייל לא מוגדר. פנה לתמיכה.' })
  }
  const transporter = makeCountedTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user, pass },
  })
  const html = renderEmail({
    heading: 'קוד האימות שלך',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
        הזן את הקוד הזה בתוכנה כדי לסיים את ההרשמה:
      </p>
      <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="font-size:36px;letter-spacing:8px;font-weight:700;font-family:ui-monospace,monospace;color:#D4A574;">${code}</div>
      </div>
      <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
        הקוד תקף ל-15 דקות. אם לא ביקשת אותו, אפשר להתעלם מהמייל הזה.
      </p>
      <p style="font-size:11px;margin:0;color:#5C5444;">
        אל תשתף את הקוד הזה עם אף אחד.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: email,
    subject: `קוד אימות: ${code} · פריימליין`,
    html,
    text: `קוד האימות שלך: ${code}\nתקף ל-15 דקות.`,
  })

  return res.status(200).json({ ok: true })
}

async function handleSignupVerifyCode(req: VercelRequest, res: VercelResponse) {
  const body = req.body as {
    email?: string
    code?: string
    password?: string
    name?: string
    marketingOptIn?: boolean
    ref?: string
  }
  const email = (body.email || '').trim().toLowerCase()
  const code = (body.code || '').trim()
  const password = body.password || ''
  const displayName = (body.name || '').trim().slice(0, 100) || undefined
  // OPT-IN by default false — Israeli תקשורת law sec. 30א needs
  // a clear affirmative tick to count as consent. We never default
  // this to true even if the body omits it.
  const marketingOptIn = body.marketingOptIn === true

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל לא תקינה' })
  }
  // Provider whitelist mirror — request-code already gates this,
  // but if a hostile client somehow lands a code for a disallowed
  // domain (e.g. the rule was added after the code was minted) we
  // still refuse to materialize the Firebase user.
  if (!isAllowedEmailDomain(email)) {
    return res.status(400).json({
      ok: false,
      error: EMAIL_DOMAIN_REJECTION_MESSAGE,
    })
  }
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ ok: false, error: 'קוד אימות לא תקין' })
  }
  if (!password || password.length < 6) {
    return res
      .status(400)
      .json({ ok: false, error: 'סיסמה חייבת להיות לפחות 6 תווים' })
  }

  const codeId = sanitizeEmailKey(email)
  const db = getDb()
  const ref = db.collection('emailVerifications').doc(codeId)
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  const submittedHash = hashCode(code, salt)

  // Validate inside a transaction so concurrent verify attempts
  // can't race past the attempts counter.
  const txnResult = await db.runTransaction<
    | { ok: true; email: string }
    | { ok: false; status: number; error: string }
  >(async (txn) => {
    const snap = await txn.get(ref)
    if (!snap.exists) {
      return { ok: false, status: 400, error: 'קוד פג תוקף. בקש קוד חדש' }
    }
    const data = snap.data() as {
      email?: string
      codeHash?: string
      expiresAt?: number
      attempts?: number
    }
    const attempts = typeof data.attempts === 'number' ? data.attempts : 0
    if (attempts >= 5) {
      txn.delete(ref)
      return {
        ok: false,
        status: 400,
        error: 'יותר מדי ניסיונות שגויים. בקש קוד חדש.',
      }
    }
    if (typeof data.expiresAt !== 'number' || data.expiresAt < Date.now()) {
      txn.delete(ref)
      return { ok: false, status: 400, error: 'קוד פג תוקף. בקש קוד חדש' }
    }
    if (data.codeHash !== submittedHash) {
      txn.update(ref, { attempts: attempts + 1 })
      return { ok: false, status: 400, error: 'קוד שגוי' }
    }
    // Match. Delete the doc to make the code single-use.
    txn.delete(ref)
    return { ok: true, email: data.email || email }
  })

  if (!txnResult.ok) {
    return res.status(txnResult.status).json({ ok: false, error: txnResult.error })
  }

  // Create the Firebase Auth user, already-verified.
  let createdUid: string | null = null
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const created = await getAuth(getFirebase()).createUser({
      email,
      password,
      displayName,
      emailVerified: true,
    })
    createdUid = created.uid
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'auth/email-already-exists') {
      // Race: someone else (or the same user from another tab)
      // verified between our code-issued and code-verified steps.
      // Return success — the account exists, the caller can sign
      // in normally.
      return res.status(200).json({ ok: true, alreadyExisted: true })
    }
    console.error('[paypal/signup-verify-code] createUser failed:', err)
    return res
      .status(500)
      .json({ ok: false, error: 'יצירת המשתמש נכשלה. נסה שוב.' })
  }

  // Persist marketing opt-in (and the email + timestamp for audit)
  // to the user doc BEFORE the desktop's first sign-in. The desktop's
  // loadOrCreateUserDoc uses merge:true so it won't clobber these
  // fields; it just adds its own (deviceId, version, etc.).
  // Best-effort: an error here doesn't fail the signup — the user
  // is already created in Firebase, we just lose their marketing
  // preference. Logged so we can backfill manually if it ever
  // happens.
  if (createdUid) {
    try {
      await db
        .collection('users')
        .doc(createdUid)
        .set(
          {
            email,
            // Persist the display name to the user doc too — the admin
            // panel + other reads use `users/{uid}.name`. Previously we
            // only set it on the Firebase Auth user, so web signups
            // showed no name. Only write when provided so we never
            // clobber an existing name with empty.
            ...(displayName ? { name: displayName } : {}),
            marketingOptIn,
            marketingOptInAt: marketingOptIn ? new Date().toISOString() : null,
            createdAt: new Date().toISOString(),
          },
          { merge: true },
        )
    } catch (err) {
      console.warn(
        '[paypal/signup-verify-code] user doc write failed (continuing):',
        err,
      )
    }
    // Attribute this new account to a referral partner if the buyer
    // arrived through a partner link (?ref=...). Best-effort — never
    // fails the signup.
    await stampReferralOnSignup(createdUid, body.ref)
  }

  return res.status(200).json({ ok: true })
}

/* ─────────────────────────────────────────────────────────────
 *  Verify-existing flow (for users who signed up BEFORE we
 *  required verification). On their next login the desktop app
 *  detects emailVerified=false and routes them through the
 *  blocking VerifyEmailScreen, which calls these two endpoints.
 *  Symmetric to the signup-* pair, but instead of creating a
 *  Firebase user it flips emailVerified=true on the existing
 *  one.
 * ───────────────────────────────────────────────────────────── */

async function handleVerifyExistingRequestCode(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string }
  const idToken = (body.idToken || '').trim()
  if (!idToken) {
    return res.status(401).json({ ok: false, error: 'missing id token' })
  }
  let uid: string
  let email: string
  let alreadyVerified = false
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const decoded = await getAuth(getFirebase()).verifyIdToken(idToken)
    uid = decoded.uid
    email = (decoded.email || '').toLowerCase().trim()
    if (!email) {
      return res.status(400).json({ ok: false, error: 'No email on account' })
    }
    alreadyVerified = !!decoded.email_verified
  } catch (err) {
    console.error('[paypal/verify-existing-request-code] token verify failed', err)
    return res.status(401).json({ ok: false, error: 'invalid id token' })
  }
  if (alreadyVerified) {
    // Nothing to do; the desktop just needs to reload its cached
    // Firebase user record.
    return res.status(200).json({ ok: true, alreadyVerified: true })
  }

  // Rate limit so the existing-user verify flow can't be turned
  // into an email blaster or used to enumerate registered users.
  const ip =
    (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ||
    'unknown'
  const allowed = await Promise.all([
    tryRateLimit(`verify-existing_uid_${uid}`, 5, 60 * 60),
    tryRateLimit(`verify-existing_ip_${ip.replace(/[^a-z0-9_.-]/gi, '_').slice(0, 60)}`, 30, 60 * 60),
  ])
  if (!allowed.every(Boolean)) {
    return res.status(429).json({
      ok: false,
      error: 'יותר מדי בקשות. נסה שוב בעוד שעה.',
    })
  }

  // Reuse the same emailVerifications/{email} doc shape as the
  // signup flow — it's the same one-shot 6-digit code, just
  // applied to a different post-validation action.
  const code = String(Math.floor(100000 + Math.random() * 900000))
  const codeId = sanitizeEmailKey(email)
  const ttlSecs = 15 * 60
  const expiresAt = Date.now() + ttlSecs * 1000
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  const codeHash = hashCode(code, salt)

  const db = getDb()
  await db
    .collection('emailVerifications')
    .doc(codeId)
    .set({
      email,
      uid,
      codeHash,
      expiresAt,
      attempts: 0,
      createdAt: Date.now(),
      purpose: 'verify-existing',
    })

  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    return res
      .status(500)
      .json({ ok: false, error: 'שירות שליחת המייל לא מוגדר. פנה לתמיכה.' })
  }
  const transporter = makeCountedTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user, pass },
  })
  const html = renderEmail({
    heading: 'אימות כתובת המייל',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
        הוספנו דרישה לאמת את כתובת המייל לכל המשתמשים. הזן את הקוד הבא בתוכנה כדי להמשיך:
      </p>
      <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="font-size:36px;letter-spacing:8px;font-weight:700;font-family:ui-monospace,monospace;color:#D4A574;">${code}</div>
      </div>
      <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
        הקוד תקף ל-15 דקות. אם לא ביקשת אותו, יש לפנות לתמיכה, ייתכן שמישהו מנסה להיכנס לחשבון שלך.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: email,
    subject: `קוד אימות: ${code} · פריימליין`,
    html,
    text: `קוד אימות לחשבון שלך: ${code}\nתקף ל-15 דקות.`,
  })

  return res.status(200).json({ ok: true, email })
}

async function handleVerifyExistingConfirmCode(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string; code?: string }
  const idToken = (body.idToken || '').trim()
  const code = (body.code || '').trim()
  if (!idToken) {
    return res.status(401).json({ ok: false, error: 'missing id token' })
  }
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ ok: false, error: 'קוד אימות לא תקין' })
  }
  let uid: string
  let email: string
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const decoded = await getAuth(getFirebase()).verifyIdToken(idToken)
    uid = decoded.uid
    email = (decoded.email || '').toLowerCase().trim()
    if (!email) {
      return res.status(400).json({ ok: false, error: 'No email on account' })
    }
  } catch (err) {
    console.error('[paypal/verify-existing-confirm-code] token verify failed', err)
    return res.status(401).json({ ok: false, error: 'invalid id token' })
  }

  const codeId = sanitizeEmailKey(email)
  const db = getDb()
  const ref = db.collection('emailVerifications').doc(codeId)
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  const submittedHash = hashCode(code, salt)

  const txnResult = await db.runTransaction<
    | { ok: true }
    | { ok: false; status: number; error: string }
  >(async (txn) => {
    const snap = await txn.get(ref)
    if (!snap.exists) {
      return { ok: false, status: 400, error: 'קוד פג תוקף. בקש קוד חדש' }
    }
    const data = snap.data() as {
      email?: string
      uid?: string
      codeHash?: string
      expiresAt?: number
      attempts?: number
      purpose?: string
    }
    // Cross-validate: the code doc must belong to the same uid +
    // email we just verified. Defends against the case where two
    // different users (different uids on the same email — shouldn't
    // happen, but) both have a code outstanding.
    if (data.uid && data.uid !== uid) {
      return {
        ok: false,
        status: 400,
        error: 'הקוד לא משוייך לחשבון הזה. בקש קוד חדש',
      }
    }
    const attempts = typeof data.attempts === 'number' ? data.attempts : 0
    if (attempts >= 5) {
      txn.delete(ref)
      return {
        ok: false,
        status: 400,
        error: 'יותר מדי ניסיונות שגויים. בקש קוד חדש.',
      }
    }
    if (typeof data.expiresAt !== 'number' || data.expiresAt < Date.now()) {
      txn.delete(ref)
      return { ok: false, status: 400, error: 'קוד פג תוקף. בקש קוד חדש' }
    }
    if (data.codeHash !== submittedHash) {
      txn.update(ref, { attempts: attempts + 1 })
      return { ok: false, status: 400, error: 'קוד שגוי' }
    }
    txn.delete(ref)
    return { ok: true }
  })

  if (!txnResult.ok) {
    return res.status(txnResult.status).json({ ok: false, error: txnResult.error })
  }

  // Flip the user's emailVerified flag. The desktop will then call
  // user.reload() to pick up the change locally.
  try {
    const { getAuth } = await import('firebase-admin/auth')
    await getAuth(getFirebase()).updateUser(uid, { emailVerified: true })
  } catch (err) {
    console.error('[paypal/verify-existing-confirm-code] updateUser failed:', err)
    return res
      .status(500)
      .json({ ok: false, error: 'עדכון הסטטוס נכשל. נסה שוב.' })
  }
  return res.status(200).json({ ok: true })
}

/* ─────────────────────────────────────────────────────────────
 *  Migration: set emailVerified=true on every existing Firebase
 *  user.
 *
 *  (No longer required for the standard rollout — the user opted
 *  to force every existing user through verify-existing-* on
 *  their next login instead. Kept as an admin tool for support
 *  cases where you need to grandfather someone in manually.)
 *
 *  Idempotent: re-running just no-ops on users already verified.
 * ───────────────────────────────────────────────────────────── */
async function handleAdminMigrateEmailVerified(
  req: VercelRequest,
  res: VercelResponse,
) {
  // Full admin gate (gateKey + idToken + 12h adminToken). This bulk
  // mutation marks EVERY user as email-verified — a bare idToken is
  // not enough.
  const admin = await verifyAdminStepUp(req)
  if (!admin) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const { getAuth } = await import('firebase-admin/auth')
  const auth = getAuth(getFirebase())
  let updated = 0
  let nextPageToken: string | undefined
  try {
    do {
      const page = await auth.listUsers(1000, nextPageToken)
      for (const user of page.users) {
        if (!user.emailVerified) {
          await auth.updateUser(user.uid, { emailVerified: true })
          updated++
        }
      }
      nextPageToken = page.pageToken
    } while (nextPageToken)
  } catch (err) {
    console.error('[paypal/admin-migrate-email-verified] failed:', err)
    return res
      .status(500)
      .json({ ok: false, error: err instanceof Error ? err.message : 'failed', updated })
  }
  return res.status(200).json({ ok: true, updated })
}

/* ─────────────────────────────────────────────────────────────
 *  Unified email-template helper. Inlined per file (NOT shared
 *  from one module) because Vercel's per-function bundler has
 *  proven flaky with helper-only imports out of api/. Every file
 *  that sends mail keeps its own copy — keep them in sync if you
 *  change the chrome.
 *
 *  Style: dark-mode-only with gold accents, matches the desktop
 *  app's UI palette. Body content goes between the brand wordmark
 *  and the closing card border. Each caller writes only its
 *  variable content (heading text + body HTML) and gets the
 *  consistent dark frame for free.
 * ───────────────────────────────────────────────────────────── */
function renderEmail(args: {
  heading: string
  contentHtml: string
  extraHead?: string
}): string {
  // Brand palette mirroring src/index.css — warm espresso bg, copper
  // accent, cream foreground. Replaces the earlier "generic dark +
  // bright yellow" Material-look that didn't match the desktop app
  // or the website at all. Rubik is the website's display font; we
  // request it from Google Fonts but fall back gracefully because
  // most email clients strip remote stylesheets.
  return `<!doctype html>
<html dir="rtl" lang="he">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta name="color-scheme" content="only dark"/>
  <meta name="supported-color-schemes" content="only dark"/>
  <link href="https://fonts.googleapis.com/css2?family=Rubik:wght@400;500;700&display=swap" rel="stylesheet"/>
  ${args.extraHead ?? ''}
</head>
<body style="margin:0;padding:0;background:#16110D;font-family:'Rubik',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',sans-serif;color:#F5EFE6;direction:rtl;-webkit-font-smoothing:antialiased;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#16110D;padding:48px 20px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:540px;background:#2A211A;border-radius:10px;border:1px solid rgba(245,239,230,0.08);box-shadow:0 24px 48px rgba(13,8,4,0.55);">
<tr><td style="padding:40px 36px;text-align:right;direction:rtl;">
  <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#8B8170;margin:0 0 14px;font-weight:500;direction:rtl;text-align:right;">— פריימליין</div>
  <h1 style="font-size:28px;margin:0 0 22px;color:#F5EFE6;font-weight:500;line-height:1.18;letter-spacing:-0.015em;direction:rtl;text-align:right;">${args.heading}</h1>
  ${args.contentHtml}
</td></tr>
</table>
<div style="margin:24px auto 0;font-size:10px;letter-spacing:0.18em;color:#5C5444;text-align:center;">— פריימליין —</div>
</td></tr>
</table>
</body>
</html>`
}

/* ─────────────────────────────────────────────────────────────
 *  Admin: send a test email of any template to a target inbox.
 *
 *  Lets the operator preview how a template actually renders in
 *  Gmail / Outlook / Apple Mail without going through the real
 *  user flow (no need to actually expire a key just to see what
 *  the expiry reminder looks like). Each "template" is a tiny
 *  inline factory that produces a complete HTML + subject pair
 *  from mock data.
 *
 *  Admin-allowlist gated. The target email is whatever the
 *  caller types — the admin is trusted to type their own address.
 * ───────────────────────────────────────────────────────────── */

type TestEmailKind =
  | 'welcome-subscription'
  | 'pro-activated'
  | 'cancellation'
  | 'verify-signup'
  | 'verify-existing'
  | 'reset-password'
  | 'capture-key'
  | 'renewal-extension'
  | 'expiry-reminder'
  | 'annual-report'
  | 'payment-failed'
  | 'plan-switch'
  | 'purge-warning-subscription'
  | 'purge-warning-trial'

function buildTestEmail(kind: TestEmailKind): { subject: string; html: string } {
  // Mock data — deliberately recognisable so the recipient can
  // tell "yep this is the test version" at a glance. All values
  // are static strings; no real PII leaks.
  const mockKey = 'TEST-XXXX-YYYY-ZZZZ'
  const mockExpiry = '01.06.2026'
  const mockSubId = 'I-TESTSUBSCRIPTION'

  switch (kind) {
    case 'welcome-subscription':
      return {
        subject: '[בדיקה] המנוי שלך פעיל · פריימליין Pro',
        html: renderEmail({
          heading: 'ברוך הבא ל-Pro 🎉',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
              [תצוגת בדיקה] המנוי שלך פעיל! מצורף מפתח Pro לתוכנה <strong>פריימליין</strong>.
            </p>
            <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
              <div style="font-size:11px;color:#8B8170;margin-bottom:8px;">מפתח המוצר</div>
              <div dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:22px;color:#D4A574;letter-spacing:0.08em;font-weight:700;">${mockKey}</div>
            </div>
            <h3 style="font-size:14px;margin:24px 0 8px;color:#F5EFE6;font-weight:600;">פרטי המנוי</h3>
            <div style="font-size:13px;line-height:1.9;color:#C9BFA8;">
              <div>• תוכנית: חודשי (9 ₪)</div>
              <div>• חיוב הבא: ${mockExpiry}</div>
              <div>• מתחדש אוטומטית עד שתבטל</div>
              <div>• ניהול / ביטול: <a href="${WEBSITE_BASE}/account" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/account</a></div>
            </div>
            <p style="margin:24px 0 0;font-size:11px;color:#5C5444;">
              מנוי ID: <span dir="ltr">${mockSubId}</span>
            </p>
          `,
        }),
      }
    case 'pro-activated':
      return {
        subject: '[בדיקה] ✓ החשבון שלך פעיל · פריימליין Pro',
        html: renderEmail({
          heading: '✓ החשבון שלך עכשיו Pro',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
              [תצוגת בדיקה] המפתח הופעל בהצלחה, וכעת יש לך גישה מלאה לכל היכולות של מנוי Pro בתוכנה <strong>פריימליין</strong>.
            </p>
            <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:20px;margin:0 0 24px;">
              <div style="display:flex;justify-content:space-between;font-size:13px;line-height:1.8;color:#C9BFA8;">
                <div>
                  <div style="color:#8B8170;font-size:11px;margin-bottom:4px;">מפתח</div>
                  <div dir="ltr" style="font-family:ui-monospace,'SF Mono',monospace;color:#D4A574;font-size:14px;font-weight:600;">…${mockKey.slice(-8)}</div>
                </div>
                <div style="text-align:left;">
                  <div style="color:#8B8170;font-size:11px;margin-bottom:4px;">בתוקף עד</div>
                  <div style="color:#F5EFE6;font-size:14px;font-weight:600;">${mockExpiry}</div>
                </div>
              </div>
            </div>
            <h3 style="font-size:14px;margin:24px 0 8px;color:#F5EFE6;font-weight:600;">מה אפשר עכשיו</h3>
            <div style="font-size:13px;line-height:1.9;color:#C9BFA8;">
              <div>• מיון אוטומטי + חוקי ניתוב מותאמים אישית</div>
              <div>• הורדה מסרטוני וידאו ב-MP3 / 1080p / 4K</div>
              <div>• המרת קבצים בין כל הפורמטים</div>
              <div>• דחיסת וידאו לגודל יעד</div>
              <div>• הצעות מחיר עם יועץ AI ופלט PDF</div>
              <div>• ניהול תשלומים והכנסות</div>
              <div>• עדכונים אוטומטיים ותמיכה מועדפת</div>
            </div>
          `,
        }),
      }
    case 'cancellation':
      return {
        subject: '[בדיקה] אישור ביטול מנוי · פריימליין',
        html: renderEmail({
          heading: 'המנוי שלך בוטל',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
              [תצוגת בדיקה] קיבלנו את בקשת הביטול שלך למנוי <strong>פריימליין Pro</strong>. הביטול בוצע מתוך דף החשבון באתר. לא תחויב שוב.
            </p>
            <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:20px;margin:0 0 24px;">
              <div style="font-size:11px;color:#8B8170;margin-bottom:6px;">הגישה ל-Pro תפעל עד</div>
              <div style="font-size:18px;color:#F5EFE6;font-weight:600;">${mockExpiry}</div>
              <div style="margin-top:10px;font-size:11px;line-height:1.6;color:#8B8170;">
                קיבלת את התקופה ששילמת עליה במלואה. לאחר מכן החשבון יחזור לחינם.
              </div>
            </div>
            <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
              [בתצוגה: ביטול בלי החזר.] כשמגיע החזר יחסי — בתוך ארבעה עשר יום מהרכישה, או במנוי שנתי — במקום התיבה למעלה מופיע סכום ההחזר, והגישה מסתיימת מיד.
            </p>
            <p style="font-size:12px;line-height:1.7;margin:18px 0 0;color:#C9BFA8;">
              משנים את דעתכם? אפשר להירשם מחדש בכל עת ב-
              <a href="${WEBSITE_BASE}/buy" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/buy</a>.
            </p>
          `,
        }),
      }
    case 'verify-signup':
      return {
        subject: '[בדיקה] קוד אימות: 123456 · פריימליין',
        html: renderEmail({
          heading: 'קוד האימות שלך',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
              [תצוגת בדיקה] הזן את הקוד הזה בתוכנה כדי לסיים את ההרשמה:
            </p>
            <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
              <div style="font-size:36px;letter-spacing:8px;font-weight:700;font-family:ui-monospace,monospace;color:#D4A574;">123456</div>
            </div>
            <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
              הקוד תקף ל-15 דקות.
            </p>
          `,
        }),
      }
    case 'verify-existing':
      return {
        subject: '[בדיקה] קוד אימות לחשבון שלך',
        html: renderEmail({
          heading: 'אימות כתובת המייל',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
              [תצוגת בדיקה] הוספנו דרישה לאמת את כתובת המייל לכל המשתמשים. הזן את הקוד הבא:
            </p>
            <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
              <div style="font-size:36px;letter-spacing:8px;font-weight:700;font-family:ui-monospace,monospace;color:#D4A574;">654321</div>
            </div>
            <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
              הקוד תקף ל-15 דקות.
            </p>
          `,
        }),
      }
    case 'reset-password':
      return {
        subject: '[בדיקה] איפוס סיסמה · פריימליין',
        html: renderEmail({
          heading: 'איפוס סיסמה',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
              [תצוגת בדיקה] קיבלנו בקשה לאיפוס הסיסמה לחשבון שלך ב<strong>פריימליין</strong>.
            </p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
              לחץ על הכפתור כדי לקבוע סיסמה חדשה:
            </p>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:0 0 24px;">
              <tr><td align="center">
                <a href="https://example.com/reset?token=test" target="_blank" style="display:inline-block;background:#B8794F;color:#F5EFE6;padding:14px 36px;border-radius:8px;text-decoration:none;font-weight:700;font-size:15px;">לאיפוס הסיסמה</a>
              </td></tr>
            </table>
            <p style="font-size:12px;line-height:1.6;margin:0 0 14px;color:#8B8170;">
              ⚠️ הקישור תקף לשעה אחת בלבד.
            </p>
          `,
        }),
      }
    case 'capture-key':
      return {
        subject: '[בדיקה] מפתח פריימליין Pro שלך',
        html: renderEmail({
          heading: 'תודה על הרכישה 🎉',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
              [תצוגת בדיקה] מצורף מפתח <span style="color:#D4A574;">Pro</span> לתוכנה <strong>פריימליין</strong> לתקופה של שנה מהיום (תוקף עד ${mockExpiry}).
            </p>
            <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
              <div style="font-size:11px;color:#8B8170;margin-bottom:8px;">מפתח המוצר</div>
              <div dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:22px;color:#D4A574;letter-spacing:0.08em;font-weight:700;">${mockKey}</div>
            </div>
            <h3 style="font-size:14px;margin:24px 0 8px;color:#F5EFE6;font-weight:600;">איך מממשים?</h3>
            <div style="font-size:13px;line-height:1.9;color:#C9BFA8;">
              <div>1. פותחים את התוכנה ונכנסים לחשבון.</div>
              <div>2. לוחצים על השם בצד שמאל למטה ← <strong>מימוש מפתח מוצר</strong>.</div>
              <div>3. מדביקים את המפתח ולוחצים <strong>אישור</strong>.</div>
            </div>
          `,
        }),
      }
    case 'renewal-extension':
      return {
        subject: '[בדיקה] חידוש מנוי פריימליין',
        html: renderEmail({
          heading: 'המנוי שלך הוארך ✓',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 20px;color:#C9BFA8;">
              [תצוגת בדיקה] הוספנו <strong>שנה</strong> נוסף למפתח Pro שלך.
            </p>
            <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:18px;margin:0 0 24px;text-align:center;">
              <div style="font-size:11px;color:#8B8170;margin-bottom:6px;">תוקף קודם</div>
              <div style="font-size:14px;color:#5C5444;text-decoration:line-through;margin-bottom:14px;">01.06.2025</div>
              <div style="font-size:11px;color:#8B8170;margin-bottom:6px;">תוקף חדש</div>
              <div style="font-size:20px;color:#7DAA6B;font-weight:700;">${mockExpiry}</div>
            </div>
          `,
        }),
      }
    case 'expiry-reminder':
      return {
        subject: '[בדיקה] ⏳ המנוי שלך מסתיים בעוד 2 ימים',
        html: renderEmail({
          heading: '⏳ המנוי שלך עומד להסתיים',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
              [תצוגת בדיקה] המפתח שלך לתוכנה <strong>פריימליין</strong> פג בעוד <strong>2 ימים</strong> (${mockExpiry}).
            </p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
              לחיצה על הכפתור למטה תעביר אותך לעמוד החידוש. המפתח שלך נשאר אותו דבר.
            </p>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:0 0 24px;">
              <tr><td align="center">
                <a href="https://example.com/buy?renew=test" target="_blank" style="display:inline-block;padding:14px 36px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:15px;">חידוש המנוי 👑</a>
              </td></tr>
            </table>
          `,
        }),
      }
    case 'annual-report':
      return {
        subject: '[בדיקה] סיכום חיובים שנתי · 2025',
        html: renderEmail({
          heading: 'סיכום חיובים שנתי · 2025',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 18px;color:#C9BFA8;">
              [תצוגת בדיקה] ריכוז כל החיובים שבוצעו על המנוי שלך במהלך 2025.
            </p>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:0 0 18px;border:1px solid rgba(245,239,230,0.08);border-radius:8px;overflow:hidden;">
              <thead>
                <tr style="background:#16110D;">
                  <th style="padding:10px 12px;text-align:right;color:#8B8170;font-weight:500;font-size:12px;">תאריך</th>
                  <th style="padding:10px 12px;text-align:left;color:#8B8170;font-weight:500;font-size:12px;direction:ltr;">סכום</th>
                </tr>
              </thead>
              <tbody style="font-size:13px;">
                <tr><td style="padding:6px 12px;border-bottom:1px solid rgba(245,239,230,0.08);color:#F5EFE6;">15.03.2025</td><td style="padding:6px 12px;border-bottom:1px solid rgba(245,239,230,0.08);color:#D4A574;text-align:left;direction:ltr;">9 ₪</td></tr>
                <tr><td style="padding:6px 12px;border-bottom:1px solid rgba(245,239,230,0.08);color:#F5EFE6;">15.06.2025</td><td style="padding:6px 12px;border-bottom:1px solid rgba(245,239,230,0.08);color:#D4A574;text-align:left;direction:ltr;">9 ₪</td></tr>
                <tr><td style="padding:6px 12px;color:#F5EFE6;">15.09.2025</td><td style="padding:6px 12px;color:#D4A574;text-align:left;direction:ltr;">9 ₪</td></tr>
              </tbody>
            </table>
            <p style="margin:14px 0;font-size:14px;color:#F5EFE6;">
              <strong>סה״כ 2025:</strong> <strong style="color:#D4A574;">27 ₪</strong>
            </p>
          `,
        }),
      }
    case 'payment-failed':
      return {
        subject: '[בדיקה] ⚠️ חיוב המנוי נכשל · נדרשת פעולה',
        html: renderEmail({
          heading: '⚠️ לא הצלחנו לחייב את המנוי',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
              [תצוגת בדיקה] ניסינו לחדש את המנוי שלך ל<strong>פריימליין Pro</strong>, אבל החיוב נכשל (כרטיס שפג תוקף / אין כיסוי).
            </p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
              PayPal ינסה שוב בימים הקרובים. כדי לא לאבד את הגישה, מומלץ לעדכן את אמצעי התשלום עכשיו.
            </p>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:0 0 24px;">
              <tr><td align="center">
                <a href="${WEBSITE_BASE}/account" target="_blank" style="display:inline-block;padding:14px 36px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:15px;">עדכון אמצעי תשלום</a>
              </td></tr>
            </table>
          `,
        }),
      }
    case 'plan-switch':
      return {
        subject: '[בדיקה] ⬆️ עברת למסלול שנתי · פריימליין',
        html: renderEmail({
          heading: '⬆️ עברת למסלול שנתי',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
              [תצוגת בדיקה] המנוי שלך עודכן בהצלחה ממסלול חודשי למסלול שנתי. הימים שנותרו במסלול הקודם נשמרו והתווספו.
            </p>
            <div style="background:#16110D;border:1px solid rgba(245,239,230,0.08);border-radius:8px;padding:20px;margin:0 0 24px;font-size:13px;line-height:1.9;color:#C9BFA8;">
              <div>• מסלול חדש: שנתי</div>
              <div>• בתוקף עד: ${mockExpiry}</div>
              <div>• חיוב הבא: ${mockExpiry}</div>
              <div>• מתחדש אוטומטית עד שתבטל</div>
            </div>
            <p style="font-size:12px;line-height:1.7;margin:0;color:#8B8170;">
              ניהול המנוי: <a href="${WEBSITE_BASE}/account" style="color:#D4A574;text-decoration:underline;">${WEBSITE_BASE}/account</a>
            </p>
          `,
        }),
      }
    case 'purge-warning-subscription':
      return {
        subject: '[בדיקה] ⚠️ הגישה הסתיימה · סבבי התיקונים יימחקו בעוד 14 ימים',
        html: renderEmail({
          heading: '⚠️ הגישה הסתיימה · סבבי התיקונים יימחקו בקרוב',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
              [תצוגת בדיקה] המנוי שלך ל<strong>פריימליין</strong> הסתיים, ואין יותר גישה לסבבי התיקונים שהעלית.
            </p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
              סבבי התיקונים שלך (הסרטונים, התמונות וההקלטות) יימחקו לצמיתות בעוד <strong>14 ימים</strong> (${mockExpiry}). חידוש המנוי לפני התאריך הזה ישמור את כל הסבבים.
            </p>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:18px 0 24px;">
              <tr><td align="center">
                <a href="${WEBSITE_BASE}/buy" target="_blank" style="display:inline-block;padding:14px 36px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:15px;">חידוש ושמירת הסבבים 👑</a>
              </td></tr>
            </table>
            <p style="font-size:12px;margin:0;color:#5C5444;">
              לא רוצים להמשיך? אין צורך לעשות דבר, סבבי התיקונים יימחקו אוטומטית בתאריך הנ"ל.
            </p>
          `,
        }),
      }
    case 'purge-warning-trial':
      return {
        subject: '[בדיקה] ⚠️ הניסיון הסתיים · סבבי התיקונים יימחקו בעוד 14 ימים',
        html: renderEmail({
          heading: '⚠️ הגישה הסתיימה · סבבי התיקונים יימחקו בקרוב',
          contentHtml: `
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
              [תצוגת בדיקה] תקופת הניסיון שלך ל<strong>פריימליין</strong> הסתיימה, ואין יותר גישה לסבבי התיקונים שהעלית.
            </p>
            <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
              סבבי התיקונים שלך (הסרטונים, התמונות וההקלטות) יימחקו לצמיתות בעוד <strong>14 ימים</strong> (${mockExpiry}). שדרוג למנוי לפני התאריך הזה ישמור את כל הסבבים.
            </p>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin:18px 0 24px;">
              <tr><td align="center">
                <a href="${WEBSITE_BASE}/buy" target="_blank" style="display:inline-block;padding:14px 36px;border-radius:8px;background:#B8794F;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:15px;">שדרוג ושמירת הסבבים 👑</a>
              </td></tr>
            </table>
            <p style="font-size:12px;margin:0;color:#5C5444;">
              לא רוצים להמשיך? אין צורך לעשות דבר, סבבי התיקונים יימחקו אוטומטית בתאריך הנ"ל.
            </p>
          `,
        }),
      }
  }
}

async function handleAdminSendTestEmail(req: VercelRequest, res: VercelResponse) {
  // Full admin gate (gateKey + idToken + 12h adminToken). Sending mail
  // on the brand's behalf is a sensitive action — bare idToken is not
  // enough.
  const admin = await verifyAdminStepUp(req)
  if (!admin) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const body = req.body as { targetEmail?: string; kind?: string }
  const targetEmail = (body.targetEmail || '').trim().toLowerCase()
  const kind = (body.kind || '').trim() as TestEmailKind
  if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל יעד לא תקינה' })
  }
  const allowed: TestEmailKind[] = [
    'welcome-subscription',
    'pro-activated',
    'cancellation',
    'verify-signup',
    'verify-existing',
    'reset-password',
    'capture-key',
    'renewal-extension',
    'expiry-reminder',
    'annual-report',
    'payment-failed',
    'plan-switch',
    'purge-warning-subscription',
    'purge-warning-trial',
  ]
  if (!allowed.includes(kind)) {
    return res.status(400).json({ ok: false, error: `unknown template: ${kind}` })
  }

  const { subject, html } = buildTestEmail(kind)
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    return res.status(500).json({ ok: false, error: 'GMAIL credentials not set' })
  }
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  try {
    await transporter.sendMail({
      from: `"פריימליין" <${user}>`,
      to: targetEmail,
      subject,
      html,
    })
  } catch (err) {
    console.error('[paypal/admin-send-test-email] sendMail failed:', err)
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'send failed',
    })
  }
  return res.status(200).json({ ok: true, sentTo: targetEmail, kind })
}

/** Admin-only: create a SUMIT test document (draft) and optionally
 *  email it. Returns the RAW SUMIT response so we can confirm the API
 *  contract + see the document URL / any error message. */
async function handleAdminTestSumit(req: VercelRequest, res: VercelResponse) {
  // Full admin gate (gateKey + idToken + 12h adminToken).
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const email = admin
  const body = req.body as { targetEmail?: string }
  const targetEmail = (body.targetEmail || '').trim().toLowerCase()
  if (!sumitConfigured()) {
    return res.status(400).json({
      ok: false,
      error: 'SUMIT לא מוגדר: חסר SUMIT_COMPANY_ID / SUMIT_API_KEY ב-env',
    })
  }

  const recipient = targetEmail || email
  // Always drafts, also when real receipts are on.
  const sample = {
    name: 'בדיקה · לקוח לדוגמה',
    email: recipient,
    currency: 'ILS',
    provider: await paymentProvider(),
    draft: true,
  }
  const receipt = {
    draft: true,
    ...(await sumitDocument({ ...sample, reference: `test-${Date.now()}`, description: 'פריימליין · מנוי חודשי (בדיקה)', amount: 9 })),
  }
  const credit = receipt.documentId
    ? await sumitDocument({
        ...sample,
        reference: `test-credit-${Date.now()}`,
        description: 'החזר על פריימליין · מנוי חודשי (בדיקה)',
        amount: 4,
        credits: { documentId: receipt.documentId, amount: 9 },
      })
    : null

  // If a document URL came back, also email it so the admin sees the
  // full end-to-end flow (issue → our mailbox).
  let emailed = false
  if (receipt.ok && receipt.url) {
    try {
      await sendReceiptEmail({
        to: recipient,
        url: receipt.url,
        amount: 9,
        currency: 'ILS',
        description: 'פריימליין · מנוי חודשי (בדיקה)',
        draft: receipt.draft,
      })
      emailed = true
    } catch (err) {
      console.warn('[sumit-test] email failed:', err)
    }
    // Log the test receipt too, so the admin sees the receipts list
    // update live after a test. Flagged test:true so it's clearly
    // distinguishable from real payment receipts.
    try {
      await getDb()
        .collection('receipts')
        .add({
          at: new Date().toISOString(),
          email: recipient,
          amount: 9,
          currency: 'ILS',
          description: 'פריימליין · מנוי חודשי (בדיקה)',
          documentNumber: receipt.documentNumber ?? null,
          url: receipt.url,
          draft: receipt.draft,
          subscriptionId: null,
          test: true,
        })
    } catch (e) {
      console.warn('[sumit-test] receipt log write failed:', e)
    }
  }

  return res.status(200).json({
    ok: receipt.ok,
    draft: receipt.draft,
    url: receipt.url || null,
    documentNumber: receipt.documentNumber ?? null,
    emailed,
    error: receipt.error || null,
    // RAW response from SUMIT — lets us confirm field names live.
    raw: receipt.raw ?? null,
    credit: credit && { ok: credit.ok, url: credit.url || null, error: credit.error || null, raw: credit.raw ?? null },
  })
}

/* ─────────────────────────────────────────────────────────────
 *  Admin: broadcast a marketing email to every user who opted
 *  in at signup (users/{uid}.marketingOptIn === true).
 *
 *  Each recipient gets a personalised unsubscribe link in the
 *  footer (signed token referencing their uid). Israeli תקשורת
 *  law sec. 30א requires every promotional email to include a
 *  one-click opt-out, regardless of how the opt-in was captured.
 *
 *  Throttling: Gmail SMTP caps free accounts at ~500/day. We
 *  iterate the recipient list sequentially with a tiny sleep
 *  between sends to avoid tripping the rate-limit and getting
 *  the whole account temporarily suspended. For lists > ~400
 *  the operator should split the broadcast across days OR move
 *  to a transactional provider; we'll cross that bridge when
 *  the user base actually approaches that size.
 *
 *  Failures don't abort the broadcast — we log the address that
 *  failed and continue. The response includes counts so the
 *  operator can see how many got through.
 * ───────────────────────────────────────────────────────────── */

function unsubscribeToken(uid: string): string {
  // Plain HMAC of the uid — no expiry. Recipients of old marketing
  // emails should still be able to click and unsubscribe years
  // later. The HMAC means an attacker can't unsubscribe arbitrary
  // uids by guessing their token; they'd need the secret.
  return crypto
    .createHmac('sha256', tokenSecret())
    .update(uid)
    .digest('hex')
}

function verifyUnsubscribeToken(uid: string, token: string): boolean {
  const expected = unsubscribeToken(uid)
  if (expected.length !== token.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(token))
  } catch {
    return false
  }
}

/* ─────────────────────────────────────────────────────────────
 *  Admin: list every user currently on the newsletter (marketing)
 *  list — the actual email addresses, not just a count. Powers the
 *  "ניוזלטר" tab so the operator can see who's subscribed, copy the
 *  addresses, or export them.
 *
 *  Gated by the regular 2FA admin session (verifyAdmin2FA) — same as
 *  the Users tab, which already exposes every user's email. Reads run
 *  on tab mount, so step-up here would loop the biometric prompt; the
 *  sensitive WRITE (mass-mailing) keeps its full step-up gate.
 * ───────────────────────────────────────────────────────────── */
/** Marketing audience segment. 'free' = opted-in users WITHOUT an active
 *  Pro entitlement (this deliberately includes users on an active 7-day
 *  trial — they're not paying Pro). 'pro' = active Pro entitlement. */
type MarketingAudience = 'all' | 'free' | 'pro'
function normAudience(v: unknown): MarketingAudience {
  return v === 'free' || v === 'pro' ? v : 'all'
}

/** Set of uids that currently hold an active Pro entitlement — a redeemed
 *  key whose expiry (with grace) is still valid. Same definition the rest
 *  of the system uses (isProEntitlementActive), so segments stay honest. */
async function proUidSet(
  db: ReturnType<typeof getDb>,
): Promise<Set<string>> {
  const keysSnap = await db.collection('productKeys').get()
  const pro = new Set<string>()
  for (const k of keysSnap.docs) {
    const d = k.data() as {
      redeemedBy?: string | null
      expiresAt?: string | null
      subscriptionStatus?: string | null
    }
    if (
      d.redeemedBy &&
      isProEntitlementActive({
        expiresAt: d.expiresAt,
        subscriptionStatus: d.subscriptionStatus,
      })
    ) {
      pro.add(d.redeemedBy)
    }
  }
  return pro
}

/** All opted-in recipients, filtered to the requested audience. */
async function marketingRecipients(
  db: ReturnType<typeof getDb>,
  audience: MarketingAudience,
): Promise<Array<{ uid: string; email: string; optInAt: string | null }>> {
  const snap = await db
    .collection('users')
    .where('marketingOptIn', '==', true)
    .get()
  let recipients: Array<{ uid: string; email: string; optInAt: string | null }> =
    []
  for (const d of snap.docs) {
    const data = d.data() as { email?: string; marketingOptInAt?: unknown }
    const e = typeof data.email === 'string' ? data.email.trim().toLowerCase() : ''
    if (!e) continue
    const optInAt =
      typeof data.marketingOptInAt === 'string' ? data.marketingOptInAt : null
    recipients.push({ uid: d.id, email: e, optInAt })
  }
  if (audience !== 'all') {
    const pro = await proUidSet(db)
    recipients = recipients.filter((r) =>
      audience === 'pro' ? pro.has(r.uid) : !pro.has(r.uid),
    )
  }
  // Newest opt-ins first; entries without a timestamp sink to the bottom.
  recipients.sort((a, b) => (b.optInAt ?? '').localeCompare(a.optInAt ?? ''))
  return recipients
}

async function handleAdminListMarketingRecipients(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const audience = normAudience((req.body as { audience?: string })?.audience)
  const recipients = await marketingRecipients(getDb(), audience)
  return res.status(200).json({
    ok: true,
    count: recipients.length,
    recipients,
  })
}

/* ─────────────────────────────────────────────────────────────
 *  Admin: newsletter presets — reusable saved drafts (subject +
 *  heading + HTML body) so the operator doesn't rewrite a broadcast
 *  from scratch every time. Stored in `newsletterPresets`; gated by
 *  the regular 2FA session (content, not a mutation that sends mail;
 *  list runs on tab mount so step-up would loop the prompt).
 * ───────────────────────────────────────────────────────────── */
interface NewsletterPresetDoc {
  name: string
  subject: string
  heading: string
  contentHtml: string
  // JSON-serialised block list — lets the visual builder reconstruct the
  // editor exactly. contentHtml is the rendered output (source of truth
  // for the actual send); blocksJson is the editable representation.
  blocksJson: string
  updatedAt: string
}

async function handleAdminNewsletterPresetsList(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const snap = await getDb().collection('newsletterPresets').get()
  const presets = snap.docs
    .map((d) => {
      const p = d.data() as Partial<NewsletterPresetDoc>
      return {
        id: d.id,
        name: p.name || '(ללא שם)',
        subject: p.subject || '',
        heading: p.heading || '',
        contentHtml: p.contentHtml || '',
        blocksJson: p.blocksJson || '',
        updatedAt: p.updatedAt || '',
      }
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return res.status(200).json({ ok: true, presets })
}

async function handleAdminNewsletterPresetSave(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const b = (req.body || {}) as {
    id?: string
    name?: string
    subject?: string
    heading?: string
    contentHtml?: string
    blocksJson?: string
  }
  const name = String(b.name || '').trim().slice(0, 80)
  if (!name) {
    return res.status(400).json({ ok: false, error: 'יש לתת שם לפריסט' })
  }
  const doc: NewsletterPresetDoc = {
    name,
    subject: String(b.subject || '').slice(0, 200),
    heading: String(b.heading || '').slice(0, 200),
    contentHtml: String(b.contentHtml || '').slice(0, 20000),
    blocksJson: String(b.blocksJson || '').slice(0, 30000),
    updatedAt: new Date().toISOString(),
  }
  const col = getDb().collection('newsletterPresets')
  const ref = b.id ? col.doc(String(b.id)) : col.doc()
  await ref.set(doc, { merge: true })
  return res.status(200).json({ ok: true, id: ref.id })
}

async function handleAdminNewsletterPresetDelete(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const id = String((req.body as { id?: string })?.id || '').trim()
  if (!id) return res.status(400).json({ ok: false, error: 'חסר מזהה' })
  await getDb().collection('newsletterPresets').doc(id).delete()
  return res.status(200).json({ ok: true })
}

async function handleAdminSendMarketingEmail(
  req: VercelRequest,
  res: VercelResponse,
) {
  // Full admin gate (gateKey + idToken + 12h adminToken). Mass-mailing
  // the entire opted-in user base is one of the most sensitive actions
  // in the panel — a bare idToken is not enough.
  const adminEmail = await verifyAdminStepUp(req)
  if (!adminEmail) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const body = req.body as {
    subject?: string
    heading?: string
    contentHtml?: string
    dryRun?: boolean
    audience?: string
    testEmail?: string
  }
  const subject = (body.subject || '').trim().slice(0, 200)
  const heading = (body.heading || '').trim().slice(0, 100)
  const contentHtml = (body.contentHtml || '').trim()
  const dryRun = body.dryRun === true
  const audience = normAudience(body.audience)
  const testEmail = (body.testEmail || '').trim()
  if (!subject || !heading || !contentHtml) {
    return res
      .status(400)
      .json({ ok: false, error: 'יש למלא subject + heading + contentHtml' })
  }

  const db = getDb()
  // מצב "מייל ספציפי": שליחה חד-פעמית לכתובת אחת (בדיקה / הודעה נקודתית),
  // עוקף את רשימת התפוצה ואת פילוח הקהל. מנסים לאתר את ה-uid לפי המייל כדי
  // שקישור ההסרה בפוטר יעבוד; אם לא נמצא — עדיין נשלח (טוקן לא-מזיק).
  let recipients: Array<{ uid: string; email: string; optInAt: string | null }>
  if (testEmail) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(testEmail)) {
      return res.status(400).json({ ok: false, error: 'כתובת מייל לא תקינה' })
    }
    const uSnap = await db
      .collection('users')
      .where('email', '==', testEmail)
      .limit(1)
      .get()
    const uid = uSnap.empty ? '' : uSnap.docs[0].id
    recipients = [{ uid, email: testEmail, optInAt: null }]
  } else {
    recipients = await marketingRecipients(db, audience)
  }

  if (dryRun) {
    return res.status(200).json({ ok: true, recipientCount: recipients.length })
  }

  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    return res.status(500).json({ ok: false, error: 'GMAIL credentials not set' })
  }
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })

  let sent = 0
  let failed = 0
  const failures: string[] = []
  for (const r of recipients) {
    const unsubUrl = `${WEBSITE_BASE}/api/paypal?action=unsubscribe&uid=${encodeURIComponent(
      r.uid,
    )}&token=${unsubscribeToken(r.uid)}`
    const footerHtml = `
      <hr style="border:0;border-top:1px solid rgba(245,239,230,0.08);margin:28px 0 16px;"/>
      <p style="font-size:11px;color:#5C5444;line-height:1.6;margin:0;">
        אתה מקבל את המייל הזה כי בחרת לקבל עדכוני מוצר ומבצעים. <a href="${unsubUrl}" style="color:#D4A574;text-decoration:underline;">להסרה מרשימת התפוצה</a>.
      </p>
    `
    const html = renderEmail({
      heading,
      contentHtml: `${contentHtml}\n${footerHtml}`,
      // טוען את הפונטים היפים שנבחרו בבנאי הניוזלטר (Gmail/Apple Mail
      // מכבדים <link> לפונטים; לקוחות שלא — נופלים חזרה יפה ל-sans-serif).
      extraHead:
        '<link href="https://fonts.googleapis.com/css2?family=Rubik:wght@400;500;700&family=Assistant:wght@400;600;700&family=Heebo:wght@400;700&family=Varela+Round&family=Secular+One&family=Frank+Ruhl+Libre:wght@400;500;700&family=Suez+One&family=Bellefair&family=Miriam+Libre:wght@400;700&family=Alef:wght@400;700&display=swap" rel="stylesheet"/>',
    })
    try {
      await transporter.sendMail({
        from: `"פריימליין" <${user}>`,
        to: r.email,
        subject,
        html,
      })
      sent++
    } catch (err) {
      failed++
      failures.push(r.email)
      console.error(`[marketing] send to ${r.email} failed:`, err)
    }
    // Mild throttle so a 100-recipient broadcast doesn't get the
    // Gmail account flagged. 200ms between sends ≈ 5/sec which is
    // well under the daily quota for free Gmail (500/day).
    await new Promise((resolve) => setTimeout(resolve, 200))
  }

  return res.status(200).json({
    ok: true,
    recipientCount: recipients.length,
    sent,
    failed,
    failureSample: failures.slice(0, 10),
  })
}

/* ─────────────────────────────────────────────────────────────
 *  Unsubscribe (GET) — one-click marketing opt-out.
 *
 *  The marketing email footer links here. Token is an HMAC of
 *  the user's uid (no expiry — old emails should still work).
 *  On valid token we flip marketingOptIn=false and render a
 *  small "you've been unsubscribed" page. No JSON, no need for
 *  the user to be logged in — they click the link, the cookie
 *  jar doesn't matter, the token is the proof.
 * ───────────────────────────────────────────────────────────── */
async function handleUnsubscribe(req: VercelRequest, res: VercelResponse) {
  const uid = (req.query.uid as string | undefined)?.trim() || ''
  const token = (req.query.token as string | undefined)?.trim() || ''
  function htmlPage(message: string, ok: boolean): string {
    return `<!doctype html>
<html dir="rtl" lang="he">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <link href="https://fonts.googleapis.com/css2?family=Rubik:wght@400;500;700&display=swap" rel="stylesheet"/>
  <title>הסרה מרשימת דיוור</title>
</head>
<body style="margin:0;padding:0;background:#16110D;color:#F5EFE6;font-family:'Rubik',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;direction:rtl;min-height:100vh;display:flex;align-items:center;justify-content:center;-webkit-font-smoothing:antialiased;">
<div style="max-width:480px;width:90%;background:#2A211A;border-radius:10px;border:1px solid rgba(245,239,230,0.08);padding:48px 36px;text-align:center;box-shadow:0 24px 48px rgba(13,8,4,0.55);">
  <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#8B8170;margin:0 0 16px;font-weight:500;">— פריימליין</div>
  <div style="font-size:48px;margin:0 0 16px;color:${ok ? '#7DAA6B' : '#C16B5F'};line-height:1;">${ok ? '✓' : '⚠'}</div>
  <h1 style="font-size:22px;margin:0 0 14px;color:#F5EFE6;font-weight:500;line-height:1.3;letter-spacing:-0.01em;">${message}</h1>
  <p style="font-size:13px;color:#8B8170;margin:0;line-height:1.6;">ניתן להירשם מחדש מתוך הגדרות החשבון בכל עת.</p>
</div>
</body>
</html>`
  }
  if (!uid || !token || !verifyUnsubscribeToken(uid, token)) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    return res
      .status(400)
      .send(htmlPage('הקישור לא תקין או שפג תוקפו.', false))
  }
  try {
    const db = getDb()
    await db
      .collection('users')
      .doc(uid)
      .set(
        {
          marketingOptIn: false,
          marketingOptOutAt: new Date().toISOString(),
        },
        { merge: true },
      )
  } catch (err) {
    console.error('[paypal/unsubscribe] firestore write failed:', err)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    return res
      .status(500)
      .send(htmlPage('משהו השתבש. נסה שוב בעוד דקה.', false))
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  return res
    .status(200)
    .send(
      htmlPage(
        'הוסרת בהצלחה מרשימת התפוצה. לא תקבל יותר הודעות שיווקיות.',
        true,
      ),
    )
}

/* ─────────────────────────────────────────────────────────────
 *  Update marketing opt-in (session-gated)
 *
 *  Called from the /account page when the user flips the toggle.
 *  Auth: the same session JWT the /account page already holds
 *  (no need to re-prompt for password). Flips users/{uid}
 *  .marketingOptIn to the supplied boolean and stamps an
 *  audit timestamp.
 * ───────────────────────────────────────────────────────────── */
async function handleUpdateMarketingOptIn(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { token?: string; optIn?: boolean }
  const token = (body.token || '').trim()
  const optIn = body.optIn === true
  if (!token) {
    return res.status(401).json({ ok: false, error: 'invalid or expired session' })
  }
  const claims = verifySessionToken(token)
  if (!claims) {
    return res.status(401).json({ ok: false, error: 'invalid or expired session' })
  }
  try {
    const db = getDb()
    const update: Record<string, unknown> = { marketingOptIn: optIn }
    // Mirror the timestamps signup-verify-code uses so the audit
    // trail stays consistent regardless of where the opt-in flipped.
    if (optIn) {
      update.marketingOptInAt = new Date().toISOString()
    } else {
      update.marketingOptOutAt = new Date().toISOString()
    }
    await db.collection('users').doc(claims.uid).set(update, { merge: true })
  } catch (err) {
    console.error('[paypal/update-marketing-opt-in] write failed:', err)
    return res
      .status(500)
      .json({ ok: false, error: err instanceof Error ? err.message : 'failed' })
  }
  return res.status(200).json({ ok: true, marketingOptIn: optIn })
}

/* ─────────────────────────────────────────────────────────────
 *  Mint a renew token for the session user's primary key
 *
 *  Called by /account's "חידוש המנוי שלי" button. We pick the
 *  user's longest-lived owned key, sign a JWT with {uid, key}
 *  using the same HMAC scheme + RENEW_TOKEN_SECRET as the cron
 *  expiry-reminder emails, and return it. The frontend then
 *  navigates to /buy?renew=<token>, which lights up the existing
 *  yellow "חידוש מנוי קיים" panel + extends THIS key (rather than
 *  creating a brand-new one) when the payment lands.
 *
 *  Returns 404 if the user has no keys at all — that flow should
 *  go through the regular guest-purchase path instead.
 * ───────────────────────────────────────────────────────────── */

const RENEW_TOKEN_TTL_DAYS_DEFAULT = 14

function b64urlEncodePaypal(buf: Buffer): string {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}

function signRenewTokenForKey(uid: string, key: string): string {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + RENEW_TOKEN_TTL_DAYS_DEFAULT * 86400
  const header = b64urlEncodePaypal(
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
  )
  const payload = b64urlEncodePaypal(
    Buffer.from(JSON.stringify({ uid, key, iat, exp })),
  )
  const signature = b64urlEncodePaypal(
    crypto.createHmac('sha256', tokenSecret()).update(`${header}.${payload}`).digest(),
  )
  return `${header}.${payload}.${signature}`
}

interface RenewTokenClaims {
  uid: string
  key: string
  iat?: number
  exp?: number
}

function verifyRenewTokenLocal(token: string): RenewTokenClaims | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [headerB64, payloadB64, sigB64] = parts
    const expected = crypto
      .createHmac('sha256', tokenSecret())
      .update(`${headerB64}.${payloadB64}`)
      .digest()
    const actual = b64urlDecode(sigB64)
    if (expected.length !== actual.length) return null
    if (!crypto.timingSafeEqual(expected, actual)) return null
    const claims = JSON.parse(
      b64urlDecode(payloadB64).toString('utf8'),
    ) as RenewTokenClaims
    if (typeof claims.uid !== 'string' || typeof claims.key !== 'string') return null
    const now = Math.floor(Date.now() / 1000)
    if (claims.exp && claims.exp < now) return null
    return claims
  } catch {
    return null
  }
}

async function handleMintRenewToken(req: VercelRequest, res: VercelResponse) {
  const body = req.body as { token?: string }
  const token = (body.token || '').trim()
  if (!token) {
    return res.status(401).json({ ok: false, error: 'invalid or expired session' })
  }
  const claims = verifySessionToken(token)
  if (!claims) {
    return res.status(401).json({ ok: false, error: 'invalid or expired session' })
  }
  // Find the user's primary key. Same picker logic as
  // respondWithSession's profile.keyLast8 selection — longest-
  // lived owned key (so an active key wins over an expired one,
  // and the most recently-bought wins among expired-keys).
  const db = getDb()
  const snap = await db
    .collection('productKeys')
    .where('redeemedBy', '==', claims.uid)
    .limit(50)
    .get()
  // ALSO the keys this account BOUGHT but doesn't currently hold — exactly the
  // set the account page lists, since it finds subscriptions by buyer email
  // too. Without this the page shows a subscription card whose renew button
  // then reports there's nothing to renew. A key held by a DIFFERENT account
  // is excluded: having bought with an address doesn't entitle anyone to take
  // a key someone else redeemed.
  const boughtSnap = claims.email
    ? await db
        .collection('productKeys')
        .where('buyerEmail', '==', String(claims.email).toLowerCase())
        .limit(50)
        .get()
    : null
  const candidates = [
    ...snap.docs,
    ...(boughtSnap?.docs || []).filter((d) => {
      const holder = (d.data() as { redeemedBy?: string | null }).redeemedBy
      return !holder || holder === claims.uid
    }),
  ]
  if (candidates.length === 0) {
    return res
      .status(404)
      .json({ ok: false, error: 'אין לך מפתח קיים לחדש. בצע רכישה חדשה.' })
  }
  let primaryKey: string | null = null
  let primaryExpMs = 0
  for (const d of candidates) {
    const data = d.data() as { key?: string; expiresAt?: string }
    const k = typeof data.key === 'string' ? data.key : d.id
    const expMs = typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : 0
    if (!primaryKey || expMs > primaryExpMs) {
      primaryKey = k
      primaryExpMs = expMs
    }
  }
  if (!primaryKey) {
    return res.status(404).json({ ok: false, error: 'no primary key' })
  }
  const renewToken = signRenewTokenForKey(claims.uid, primaryKey)
  return res.status(200).json({ ok: true, renewToken, key: primaryKey })
}

/* ─────────────────────────────────────────────────────────────
 *  Admin: grant Pro to a user manually (bypass PayPal)
 *
 *  For support cases — complimentary access, end-to-end testing
 *  without spending money on a real PayPal payment, refund-and-
 *  reissue scenarios. Creates a productKey that's already
 *  redeemed to the target user, with expiresAt = now + days,
 *  and runs the same account-lock cleanup that real redemptions
 *  do (any prior keys on that uid get unlinked + audit-stamped).
 *  Fires the "Pro activated" email so the user knows it
 *  happened, just like a real subscription would.
 *
 *  Admin-EMAIL-allowlist gated (NOT just any session) — this
 *  bypasses payment, so it must be locked to operator hands only.
 * ───────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────
 *  Pricing read (action=get-pricing)
 *
 *  Pure read of the current live pricing — folded into this
 *  dispatcher so the Vercel Hobby plan's 12-function cap has room
 *  for the new revisions.ts. The standalone /api/pricing endpoint
 *  used to live in api/pricing.ts; this action is its replacement.
 *
 *  Public, no auth — anyone can read pricing (it's shown on the
 *  marketing site Hero + BuyPage). 60s edge cache via Cache-Control
 *  so admin price changes propagate within a minute.
 * ───────────────────────────────────────────────────────────── */
async function handleGetPricing(_req: VercelRequest, res: VercelResponse) {
  // STRICT: the price must come net from the database. If we can't
  // confirm a real DB price, return ok:false (no hardcoded fallback)
  // so the /buy page blocks checkout instead of selling at a default.
  const pricing = await loadCurrentPricingStrict()
  if (!pricing) {
    // Don't cache a failure — a transient Firestore blip shouldn't
    // pin "unavailable" for 60s at the edge.
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({ ok: false, error: 'pricing_unavailable' })
  }
  res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=3600')
  // Shape matches the legacy /api/pricing response (with `ok` flag)
  // so fetchLivePricing on the client doesn't need any branching
  // between old and new URLs.
  return res.status(200).json({ ok: true, ...pricing })
}

/* ─────────────────────────────────────────────────────────────
 *  get-terms — public read of appConfig/terms for the website
 *
 *  Mirrors what the desktop's TermsProvider already does via the
 *  Firebase Web SDK directly, but exposes the same data over HTTP
 *  so the website (which deliberately ships without Firebase
 *  Web SDK) can show the same terms in its signup modal.
 *
 *  No auth — terms of use are public-by-design. Cached for 60s
 *  at the edge so repeated modal opens don't keep hammering
 *  Firestore.
 * ───────────────────────────────────────────────────────────── */
/* ─────────────────────────────────────────────────────────────
 *  get-latest-release — public read of appReleases/latest so the
 *  marketing site's "הורדה בחינם" button always serves the newest
 *  published version (the same doc the desktop update-feed reads and
 *  the admin Updates tab publishes). Public by design — a download
 *  link isn't a secret. Cached at the edge for a minute.
 * ───────────────────────────────────────────────────────────── */
async function handleGetLatestRelease(_req: VercelRequest, res: VercelResponse) {
  try {
    const db = getDb()
    const snap = await db.collection('appReleases').doc('latest').get()
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=600')
    if (!snap.exists) {
      return res.status(200).json({ ok: true, release: null })
    }
    const d = snap.data() as {
      version?: string
      macUrl?: string
      winUrl?: string
      macUrlBackup?: string
      winUrlBackup?: string
    }
    return res.status(200).json({
      ok: true,
      release: {
        version: typeof d.version === 'string' ? d.version : '',
        macUrl: typeof d.macUrl === 'string' ? d.macUrl : '',
        winUrl: typeof d.winUrl === 'string' ? d.winUrl : '',
        macUrlBackup: typeof d.macUrlBackup === 'string' ? d.macUrlBackup : '',
        winUrlBackup: typeof d.winUrlBackup === 'string' ? d.winUrlBackup : '',
      },
    })
  } catch (err) {
    console.error('[paypal/get-latest-release] failed:', err)
    // Non-fatal — the client falls back to its hardcoded URLs.
    return res.status(200).json({ ok: false, release: null })
  }
}

/* Current published partner-terms version. Returns null when the admin
 * hasn't published a partner-terms doc yet — in that case the acceptance
 * gate keeps its legacy behavior (accepted = has a timestamp). Once a doc
 * exists, the partner's accepted version must match it or they re-accept. */
async function partnerTermsVersion(): Promise<number | null> {
  try {
    const snap = await getDb().collection('appConfig').doc('partnerTerms').get()
    if (!snap.exists) return null
    const v = (snap.data() as { version?: number }).version
    return typeof v === 'number' ? v : 0
  } catch {
    return null
  }
}

/* get-partner-terms — public read of appConfig/partnerTerms. Same shape as
 * the other legal docs; the partner dashboard's accept screen renders it
 * (falling back to its built-in copy when nothing's published yet). */
async function handleGetPartnerTerms(_req: VercelRequest, res: VercelResponse) {
  try {
    const db = getDb()
    const snap = await db.collection('appConfig').doc('partnerTerms').get()
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=600')
    if (!snap.exists) {
      return res.status(200).json({ ok: true, version: 0, lastUpdated: '', sections: [] })
    }
    const data = snap.data() as {
      version?: number
      lastUpdated?: string
      sections?: Array<{ title: string; paragraphs: string[] }>
    }
    return res.status(200).json({
      ok: true,
      version: typeof data.version === 'number' ? data.version : 0,
      lastUpdated: typeof data.lastUpdated === 'string' ? data.lastUpdated : '',
      sections: Array.isArray(data.sections) ? data.sections : [],
    })
  } catch (err) {
    console.error('[paypal/get-partner-terms] failed:', err)
    return res.status(500).json({ ok: false, error: 'לא הצלחנו לטעון את תקנון השותפים.' })
  }
}

async function handleGetTerms(_req: VercelRequest, res: VercelResponse) {
  try {
    const db = getDb()
    const snap = await db.collection('appConfig').doc('terms').get()
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=600')
    if (!snap.exists) {
      // Operator hasn't seeded the doc yet (or the very first
      // install). Return a clear stub the modal can render so the
      // user sees something actionable rather than "loading…"
      // forever. The desktop has the full canonical text — that's
      // what the operator typically publishes when they first
      // open the admin panel's TermsEditorCard.
      return res.status(200).json({
        ok: true,
        version: 0,
        lastUpdated: '',
        sections: [
          {
            title: 'תנאי השימוש טרם פורסמו',
            paragraphs: [
              'תנאי השימוש המלאים זמינים בתוכנת פריימליין לאחר התקנה.',
              'בכל שאלה אפשר לפנות אלינו במייל: help.frameline@gmail.com',
            ],
          },
        ],
      })
    }
    const data = snap.data() as {
      version?: number
      lastUpdated?: string
      sections?: Array<{ title: string; paragraphs: string[] }>
    }
    return res.status(200).json({
      ok: true,
      version: typeof data.version === 'number' ? data.version : 0,
      lastUpdated:
        typeof data.lastUpdated === 'string' ? data.lastUpdated : '',
      sections: Array.isArray(data.sections) ? data.sections : [],
    })
  } catch (err) {
    console.error('[paypal/get-terms] failed:', err)
    return res.status(500).json({
      ok: false,
      error: 'לא הצלחנו לטעון את תנאי השימוש כרגע. נסו שוב.',
    })
  }
}

/* ─────────────────────────────────────────────────────────────
 *  get-privacy — public read of appConfig/privacy for the website
 *
 *  Direct parallel to handleGetTerms. Same caching, same stub
 *  fallback, same shape. Privacy is also public-by-design — there's
 *  no point hiding the policy that explains what we do with user
 *  data behind a login.
 * ───────────────────────────────────────────────────────────── */
async function handleGetPrivacy(_req: VercelRequest, res: VercelResponse) {
  try {
    const db = getDb()
    const snap = await db.collection('appConfig').doc('privacy').get()
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=600')
    if (!snap.exists) {
      return res.status(200).json({
        ok: true,
        version: 0,
        lastUpdated: '',
        sections: [
          {
            title: 'מדיניות הפרטיות טרם פורסמה',
            paragraphs: [
              'מדיניות הפרטיות המלאה זמינה בתוכנת פריימליין לאחר התקנה.',
              'בכל שאלה אפשר לפנות אלינו במייל: help.frameline@gmail.com',
            ],
          },
        ],
      })
    }
    const data = snap.data() as {
      version?: number
      lastUpdated?: string
      sections?: Array<{ title: string; paragraphs: string[] }>
    }
    return res.status(200).json({
      ok: true,
      version: typeof data.version === 'number' ? data.version : 0,
      lastUpdated:
        typeof data.lastUpdated === 'string' ? data.lastUpdated : '',
      sections: Array.isArray(data.sections) ? data.sections : [],
    })
  } catch (err) {
    console.error('[paypal/get-privacy] failed:', err)
    return res.status(500).json({
      ok: false,
      error: 'לא הצלחנו לטעון את מדיניות הפרטיות כרגע. נסו שוב.',
    })
  }
}

/* ─────────────────────────────────────────────────────────────
 *  get-accessibility — public read of appConfig/accessibility.
 *  Same shape as terms/privacy. When the doc is missing we return
 *  EMPTY sections (not a stub): the public AccessibilityModal falls
 *  back to its built-in legally-complete statement in that case, so
 *  there's always something correct to show even before the admin
 *  customizes it.
 * ───────────────────────────────────────────────────────────── */
async function handleGetAccessibility(
  _req: VercelRequest,
  res: VercelResponse,
) {
  try {
    const db = getDb()
    const snap = await db.collection('appConfig').doc('accessibility').get()
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=600')
    if (!snap.exists) {
      return res.status(200).json({ ok: true, version: 0, lastUpdated: '', sections: [] })
    }
    const data = snap.data() as {
      version?: number
      lastUpdated?: string
      sections?: Array<{ title: string; paragraphs: string[] }>
    }
    return res.status(200).json({
      ok: true,
      version: typeof data.version === 'number' ? data.version : 0,
      lastUpdated:
        typeof data.lastUpdated === 'string' ? data.lastUpdated : '',
      sections: Array.isArray(data.sections) ? data.sections : [],
    })
  } catch (err) {
    console.error('[paypal/get-accessibility] failed:', err)
    return res.status(500).json({
      ok: false,
      error: 'לא הצלחנו לטעון את הצהרת הנגישות כרגע. נסו שוב.',
    })
  }
}

async function handleAdminGrantPro(req: VercelRequest, res: VercelResponse) {
  // Full admin gate (gateKey + idToken + 12h adminToken). Granting Pro
  // mutates a user's entitlement — a bare idToken is not enough.
  const adminEmail = await verifyAdminStepUp(req)
  if (!adminEmail) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const body = req.body as {
    targetEmail?: string
    days?: number
    reason?: string
    tier?: string
  }
  const targetEmail = (body.targetEmail || '').trim().toLowerCase()
  const days = typeof body.days === 'number' ? Math.floor(body.days) : 30
  const reason = (body.reason || '').slice(0, 200) || 'admin grant'
  // Which tier to grant. Defaults to Pro (legacy behaviour) when the admin
  // UI doesn't send one; when it does, the key AND its activation email use
  // the real tier — never a hardcoded "Pro".
  const grantTier: TierS = body.tier ? normTier(body.tier) : 'pro'

  if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל יעד לא תקינה' })
  }
  if (days <= 0 || days > 365 * 5) {
    return res
      .status(400)
      .json({ ok: false, error: 'מספר ימים לא תקין (1–1825)' })
  }

  // Look up the target Firebase user by email so we can bind the
  // key to their uid (and not just dangle it on an email).
  let targetUid: string
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const targetRecord = await getAuth(getFirebase()).getUserByEmail(targetEmail)
    targetUid = targetRecord.uid
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'auth/user-not-found') {
      return res
        .status(404)
        .json({ ok: false, error: 'משתמש עם המייל הזה לא קיים' })
    }
    console.error('[paypal/admin-grant-pro] getUserByEmail failed:', err)
    return res.status(500).json({ ok: false, error: 'lookup failed' })
  }

  const db = getDb()

  // Account-lock: unlink any prior keys the target had so the new
  // key becomes their primary. Symmetric to /api/keys/redeem and
  // the webhook auto-redeem branch.
  const priorKeysSnap = await db
    .collection('productKeys')
    .where('redeemedBy', '==', targetUid)
    .get()
  if (priorKeysSnap.docs.some((d) => billingSubsOf(d.data() as KeyDoc).length)) {
    return res.status(409).json({ ok: false, error: PAYING_ACCOUNT })
  }
  const replacedAt = new Date().toISOString()

  const newKey = generateKeyString()
  const expiresAt = new Date(Date.now() + days * 86_400_000)
  const replacedPriorKeys: string[] = []

  for (const d of priorKeysSnap.docs) {
    replacedPriorKeys.push(d.id)
    try {
      await d.ref.update({
        redeemedBy: null,
        redeemedByEmail: null,
        replacedAt,
        replacedByKey: newKey,
      })
    } catch (err) {
      console.warn(
        `[admin-grant-pro] failed to unlink prior key ${d.id}:`,
        err,
      )
    }
  }

  await db.collection('productKeys').doc(newKey).set({
    key: newKey,
    tier: grantTier,
    redeemedBy: targetUid,
    redeemedByEmail: targetEmail,
    redeemedAt: new Date().toISOString(),
    expiresAt: expiresAt.toISOString(),
    createdAt: new Date().toISOString(),
    createdBy: `admin-grant-${grantTier}:${adminEmail}`,
    buyerEmail: targetEmail,
    grantReason: reason,
    grantedByAdmin: adminEmail,
    grantedDays: days,
    replacedPriorKeys,
    // Mark as a non-paid grant so it doesn't appear in billing
    // history queries or annual-report cron sums.
    nonPaidGrant: true,
  })

  // Fire the Pro-activated email so the target knows what
  // happened. Don't fail the grant on a mail failure (it's a
  // best-effort notification, not a contract).
  try {
    await sendProActivatedEmail({
      to: targetEmail,
      key: newKey,
      validUntil: expiresAt,
      tier: grantTier,
    })
  } catch (err) {
    console.error('[admin-grant-pro] pro-activated email failed:', err)
  }

  return res.status(200).json({
    ok: true,
    key: newKey,
    expiresAt: expiresAt.toISOString(),
    replacedPriorKeys,
  })
}

/* ──────────────────────────────────────────────────────────────
 *  Referral partners — attribute signups to a promoter.
 *
 *  Each partner has a short URL-safe code; the share link is
 *  framelineapp.com/?ref=<code> (old dmplus.net links redirect there with
 *  the query intact). The code is captured in the browser and
 *  stamped onto the ACCOUNT at signup (see signup-verify-code), so
 *  any later purchase by that account is attributable to the partner
 *  (the account is the anchor — not the purchase).
 * ────────────────────────────────────────────────────────────── */

const REFERRAL_LINK_BASE = WEBSITE_BASE

interface ReferralPartnerDoc {
  name: string
  code: string
  createdAt: string
  createdBy: string
  signups: number
  // Commission agreement (optional). 'percent' = commissionValue% of
  // each charge (in the charge's currency). 'fixed' = commissionValue
  // per charge in commissionCurrency (default ILS).
  commissionType?: 'percent' | 'fixed'
  commissionValue?: number
  commissionCurrency?: string
  // When true, commission is earned on the FIRST purchase only (the
  // initial charge / first payment) — not on renewals. Applies to both
  // percent and fixed.
  commissionFirstOnly?: boolean
  // What the partner sees on their dashboard (modular). Positive
  // flags — if both money flags are off, the partner sees no money.
  visibility?: { revenue?: boolean; earnings?: boolean; counts?: boolean }
  // Dashboard login + onboarding.
  loginEmail?: string
  passwordHash?: string
  /** True after the admin sets a TEMP password — partner must change it
   *  on first login before reaching the dashboard. */
  mustChangePassword?: boolean
  /** ISO timestamp the partner accepted the partnership terms (null /
   *  absent = not yet accepted). */
  termsAcceptedAt?: string | null
  termsVersion?: string
  /** Bumped on every (temp) password issue → invalidates old tokens. */
  credEpoch?: number
}

/** Bump this when the partnership terms change to force re-acceptance. */
const PARTNER_TERMS_VERSION = '1'

interface PartnerVisibility {
  revenue: boolean
  earnings: boolean
  counts: boolean
}
const DEFAULT_VISIBILITY: PartnerVisibility = {
  revenue: false,
  earnings: true,
  counts: true,
}
function resolveVisibility(
  v: { revenue?: boolean; earnings?: boolean; counts?: boolean } | undefined,
): PartnerVisibility {
  if (!v) return { ...DEFAULT_VISIBILITY }
  return {
    revenue: v.revenue === true,
    earnings: v.earnings === true,
    counts: v.counts === true,
  }
}

/** Validate + normalise commission fields from a request body. Returns
 *  null when no (valid) commission was provided. */
function parseCommission(body: {
  commissionType?: unknown
  commissionValue?: unknown
  commissionCurrency?: unknown
}): { commissionType: 'percent' | 'fixed'; commissionValue: number; commissionCurrency: string } | null {
  const type = body.commissionType
  if (type !== 'percent' && type !== 'fixed') return null
  const value = Number(body.commissionValue)
  if (!isFinite(value) || value <= 0) return null
  if (type === 'percent' && value > 100) return null
  const currency = (String(body.commissionCurrency || 'ILS') || 'ILS')
    .toUpperCase()
    .slice(0, 8)
  return { commissionType: type, commissionValue: value, commissionCurrency: currency }
}

/* ──────────────────────────────────────────────────────────────
 *  Admin → Revenue report. Every paid charge, aggregated by month:
 *  gross, the payment companies' fees, net, each partner's payout (see
 *  partnerEarning), the owner's final take (net − all payouts), and the
 *  charges themselves: through which company, and what was refunded. idToken-gated so BOTH the
 *  website and desktop admin panels can call it.
 * ────────────────────────────────────────────────────────────── */
type RevMoney = Record<string, number>
function revAdd(obj: RevMoney, cur: string, v: number): void {
  if (!v) return
  obj[cur] = (obj[cur] || 0) + v
}
function revSub(a: RevMoney, b: RevMoney): RevMoney {
  const out: RevMoney = { ...a }
  for (const [c, v] of Object.entries(b)) out[c] = (out[c] || 0) - v
  return out
}

/** Current projected MONTHLY Cloudflare R2 cost (USD). Account is on
 *  "R2 Paid" ($0 base + usage): only storage beyond the free 10 GB is
 *  billed, at $0.015/GB-month (egress + typical ops are free). Summed
 *  from our own DB so it needs no R2-analytics permission. Mirrors
 *  fetchR2Usage() in revisions.ts — keep the rates in sync. */
async function computeCloudflareMonthlyUsd(): Promise<number> {
  try {
    const GB = 1024 * 1024 * 1024
    let bytes = 0
    const snap = await getDb().collection('revisionProjects').get()
    for (const d of snap.docs) {
      const r = d.data() as {
        r2Key?: string
        videoSizeBytes?: number
        status?: string
      }
      if (r.r2Key && r.status !== 'archived') bytes += Number(r.videoSizeBytes) || 0
    }
    const gb = bytes / GB
    return Math.max(0, gb - 10) * 0.015
  } catch (e) {
    console.warn('[revenue] cloudflare cost calc failed:', e)
    return 0
  }
}

/** Live USD→ILS rate (best-effort; falls back to ~3.7 on any error) so
 *  the Cloudflare USD cost can be folded into the ₪ bottom line. */
async function usdToIls(): Promise<number> {
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/USD')
    const j = (await r.json()) as { rates?: { ILS?: number } }
    const rate = j?.rates?.ILS
    if (typeof rate === 'number' && rate > 0) return rate
  } catch {
    /* ignore — use fallback */
  }
  return 3.7
}

/** Lightweight overview counters for the admin "נתונים כלליים" landing
 *  tab. Uses Firestore count() AGGREGATIONS — each query costs ~1 read
 *  per 1000 matched docs, not 1 per doc — so the whole tab is a handful
 *  of reads regardless of how many users exist. Numbers only, zero PII. */
async function handleAdminOverviewStats(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const db = getDb()
  const users = db.collection('users')
  const now = Date.now()
  const weekAgoIso = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString()

  // Cheap count() aggregation — no document scan, no fields pulled.
  // null on any failure so one bad metric never blanks the whole tab.
  const cnt = async (q: FirebaseFirestore.Query): Promise<number | null> => {
    try {
      const s = await q.count().get()
      return s.data().count
    } catch {
      return null
    }
  }

  // Does a redeemed product key currently grant Pro? Mirrors the
  // client isKeyActive logic exactly: perpetual (no expiresAt) →
  // active; future expiry → active; past expiry → active only inside
  // the 24h grace while the subscription is still 'active'.
  const keyGrantsPro = (k: {
    redeemedBy?: string | null
    expiresAt?: string | null
    subscriptionStatus?: string | null
  }): boolean => {
    if (!k.redeemedBy) return false
    if (!k.expiresAt) return true
    const ms = Date.parse(k.expiresAt)
    if (!Number.isFinite(ms)) return true
    if (ms > now) return true
    if (k.subscriptionStatus === 'active') return now - ms <= 24 * 60 * 60 * 1000
    return false
  }

  // ── Pro entitlement ──────────────────────────────────────────
  // Pro lives in productKeys (one tiny doc per key — far smaller than
  // the users collection, and we pull only the 3 fields we need via
  // select), PLUS the rare admin-set users.subscription === 'pro'. We
  // collect the owning uids into a Set so nobody is counted twice.
  const proUids = new Set<string>()
  try {
    const keysSnap = await db
      .collection('productKeys')
      .select('redeemedBy', 'expiresAt', 'subscriptionStatus')
      .get()
    for (const d of keysSnap.docs) {
      const k = d.data() as {
        redeemedBy?: string | null
        expiresAt?: string | null
        subscriptionStatus?: string | null
      }
      if (keyGrantsPro(k) && k.redeemedBy) proUids.add(k.redeemedBy)
    }
  } catch (e) {
    console.warn('[overview] productKeys read failed:', e)
  }
  try {
    const proFlag = await users.where('subscription', '==', 'pro').select().get()
    for (const d of proFlag.docs) proUids.add(d.id)
  } catch (e) {
    console.warn('[overview] subscription==pro read failed:', e)
  }
  const proUsers = proUids.size

  // ── Trials ───────────────────────────────────────────────────
  // Read ONLY the approved-trial docs (a small set), single-field
  // filter so NO composite index is needed, pulling only the expiry
  // field. A user who later converted to Pro keeps trialStatus
  // 'approved', so we exclude any uid already in proUids — that person
  // is a Pro subscriber now, not a trialist.
  let trialsActive: number | null = null
  let trialsExpired: number | null = null
  try {
    const tSnap = await users
      .where('trialStatus', '==', 'approved')
      .select('trialExpiresAt')
      .get()
    let active = 0
    let expired = 0
    for (const d of tSnap.docs) {
      if (proUids.has(d.id)) continue // converted to Pro — not a trial
      const exp = (d.data() as { trialExpiresAt?: string }).trialExpiresAt
      const ms = exp ? Date.parse(exp) : NaN
      if (Number.isFinite(ms) && ms > now) active++
      else expired++
    }
    trialsActive = active
    trialsExpired = expired
  } catch (e) {
    console.warn('[overview] trials read failed:', e)
  }

  const [usersTotal, newThisWeek] = await Promise.all([
    cnt(users),
    cnt(users.where('createdAt', '>=', weekAgoIso)),
  ])

  return res.status(200).json({
    ok: true,
    usersTotal,
    proUsers,
    trialsActive,
    trialsExpired,
    newThisWeek,
  })
}

async function handleAdminRevenueReport(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = (req.body || {}) as { idToken?: string }
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })

  // When SUMIT receipts are OFF (עסקת אקראי mode) the owner remits the
  // VAT himself, so it's a real deduction from his take and from the
  // partner-commission base. When ON, VAT flows through SUMIT and isn't
  // deducted here.
  const [receiptsOn, vatPercent] = await Promise.all([
    receiptsEnabled(),
    casualVatRatePercent(),
  ])

  const db = getDb()
  // Revenue is driven by the durable casualLedger (money that ACTUALLY
  // came in), unioned with any live billingHistory — NOT by whether the
  // subscription is still active. A cancelled/deleted key must never
  // erase past revenue. loadAllChargesMerged() encapsulates that union.
  const [charges, partnersSnap] = await Promise.all([
    loadAllChargesMerged(),
    db.collection('referralPartners').get(),
  ])

  const partners = new Map(partnersSnap.docs.map((p) => [p.id, p.data() as ReferralPartnerDoc]))

  interface MonthAgg {
    gross: RevMoney
    fee: RevMoney
    vat: RevMoney
    net: RevMoney
    refunded: RevMoney
    payouts: Record<string, RevMoney> // partner code → money
    providers: ProviderSums
    charges: object[]
  }
  const months = new Map<string, MonthAgg>()
  const ensureMonth = (m: string): MonthAgg => {
    let cur = months.get(m)
    if (!cur) {
      cur = {
        gross: {},
        fee: {},
        vat: {},
        net: {},
        refunded: {},
        payouts: {},
        providers: noSums(),
        charges: [],
      }
      months.set(m, cur)
    }
    return cur
  }

  for (const c of [...charges].sort((x, y) => String(x.at).localeCompare(String(y.at)))) {
    const cur = c.currency
    const b = chargeNetBreakdown(c, vatPercent, receiptsOn)
    const m = c.at ? String(c.at).slice(0, 7) : 'unknown'
    const M = ensureMonth(m)
    revAdd(M.gross, cur, b.gross)
    revAdd(M.fee, cur, b.fee)
    revAdd(M.vat, cur, b.vat)
    revAdd(M.net, cur, b.net)
    revAdd(M.refunded, cur, c.refunded)
    addSums(M.providers, c, b.fee)
    const partner = partners.get(c.referredBy)
    const payout = partnerEarning(partner, c, b.base)
    if (Object.keys(payout).length) {
      M.payouts[c.referredBy] = M.payouts[c.referredBy] || {}
      for (const [pc, v] of Object.entries(payout)) revAdd(M.payouts[c.referredBy], pc, v)
    }
    M.charges.push(adminCharge(c, b, partner ? partner.name || c.referredBy : '', payout))
  }

  // Shape output, newest month first, with per-partner payouts +
  // owner's final take (net − all payouts).
  const totalGross: RevMoney = {}
  const totalFee: RevMoney = {}
  const totalVat: RevMoney = {}
  const totalNet: RevMoney = {}
  const totalPayoutByPartner: Record<string, RevMoney> = {}

  const monthsOut = [...months.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, M]) => {
      const payoutTotal: RevMoney = {}
      const partnerRows = Object.entries(M.payouts).map(([code, money]) => {
        for (const [c, v] of Object.entries(money)) revAdd(payoutTotal, c, v)
        totalPayoutByPartner[code] = totalPayoutByPartner[code] || {}
        for (const [c, v] of Object.entries(money))
          revAdd(totalPayoutByPartner[code], c, v)
        return {
          code,
          name: partners.get(code)?.name || code,
          amount: money,
        }
      })
      for (const [c, v] of Object.entries(M.gross)) revAdd(totalGross, c, v)
      for (const [c, v] of Object.entries(M.fee)) revAdd(totalFee, c, v)
      for (const [c, v] of Object.entries(M.vat)) revAdd(totalVat, c, v)
      for (const [c, v] of Object.entries(M.net)) revAdd(totalNet, c, v)
      return {
        month,
        gross: M.gross,
        fee: M.fee,
        vat: M.vat,
        net: M.net,
        refunded: M.refunded,
        providers: M.providers,
        charges: M.charges.reverse(),
        partners: partnerRows.sort((a, b) => a.name.localeCompare(b.name)),
        ownerFinal: revSub(M.net, payoutTotal),
      }
    })

  const totalPayoutAll: RevMoney = {}
  const partnerTotals = Object.entries(totalPayoutByPartner).map(
    ([code, money]) => {
      for (const [c, v] of Object.entries(money)) revAdd(totalPayoutAll, c, v)
      return { code, name: partners.get(code)?.name || code, amount: money }
    },
  )

  // Cloudflare R2 monthly infra cost — the last deduction in the chain
  // (gross → −PayPal → −partners → −Cloudflare = real bottom line).
  const [cfUsd, fxRate] = await Promise.all([
    computeCloudflareMonthlyUsd(),
    usdToIls(),
  ])
  const cfIls = cfUsd * fxRate

  return res.status(200).json({
    ok: true,
    receiptsEnabled: receiptsOn,
    vatPercent,
    months: monthsOut,
    totals: {
      gross: totalGross,
      fee: totalFee,
      vat: totalVat,
      net: totalNet,
      partners: partnerTotals.sort((a, b) => a.name.localeCompare(b.name)),
      ownerFinal: revSub(totalNet, totalPayoutAll),
    },
    cloudflare: {
      costUsd: cfUsd,
      costIls: cfIls,
      fxRate,
    },
    provider: await paymentProvider(),
    rates: PROVIDER_RATES,
  })
}

/** Verify the caller is an admin. Returns the admin email or null. */
async function verifyAdminEmail(idToken: string): Promise<string | null> {
  if (!idToken) return null
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const decoded = await getAuth(getFirebase()).verifyIdToken(idToken.trim())
    const email = (decoded.email || '').toLowerCase()
    return ADMIN_EMAILS.includes(email) ? email : null
  } catch {
    return null
  }
}

/* ──────────────────────────────────────────────────────────────
 *  Admin 2FA — email-code second factor for the website /admin panel
 *
 *  The desktop admin panel has no 2FA (the Firebase password is the
 *  only gate). The website surface is a PUBLIC URL, so we add a
 *  per-login email code on top:
 *
 *    1. Admin signs into Firebase (email/password) in the browser →
 *       gets a real idToken (the same token every admin endpoint
 *       already verifies).
 *    2. /admin calls admin-2fa-request {idToken} → we confirm the
 *       email is in ADMIN_EMAILS, generate a 6-digit code, store it
 *       hashed in adminLoginCodes/{emailKey} (10-min TTL), email it.
 *    3. Admin enters the code → admin-2fa-verify {idToken, code} →
 *       on success we mint a short-lived admin token (HMAC JWT,
 *       use:'admin', 12h). The panel sends BOTH idToken AND this
 *       admin token on every data call; verifyAdmin2FA() requires
 *       both, so the email code is a real server-enforced boundary
 *       (not merely a UI gate) for all the new admin data endpoints.
 * ────────────────────────────────────────────────────────────── */

const ADMIN_2FA_TTL_SECONDS = 12 * 60 * 60

interface AdminTokenClaims {
  email: string
  use: 'admin'
  iat: number
  exp: number
}

function signAdminToken(email: string): string {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + ADMIN_2FA_TTL_SECONDS
  const claims: AdminTokenClaims = { email, use: 'admin', iat, exp }
  const header = b64urlEncode(
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', use: 'admin' })),
  )
  const payload = b64urlEncode(Buffer.from(JSON.stringify(claims)))
  const sig = b64urlEncode(
    crypto
      .createHmac('sha256', tokenSecret())
      .update(`${header}.${payload}`)
      .digest(),
  )
  return `${header}.${payload}.${sig}`
}

function verifyAdminToken(token: string): AdminTokenClaims | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [h, p, s] = parts
    const expected = crypto
      .createHmac('sha256', tokenSecret())
      .update(`${h}.${p}`)
      .digest()
    const actual = b64urlDecode(s)
    if (expected.length !== actual.length) return null
    if (!crypto.timingSafeEqual(expected, actual)) return null
    const claims = JSON.parse(b64urlDecode(p).toString('utf8')) as AdminTokenClaims
    if (claims.use !== 'admin') return null
    if (!claims.email || !ADMIN_EMAILS.includes(claims.email.toLowerCase())) {
      return null
    }
    const now = Math.floor(Date.now() / 1000)
    if (!claims.exp || claims.exp < now) return null
    return claims
  } catch {
    return null
  }
}

/** Gate for all NEW web-admin data endpoints. Requires BOTH a valid
 *  Firebase admin idToken AND a valid 2FA admin token for the SAME
 *  email. Returns the admin email, or null (caller should 403). */
async function verifyAdmin2FA(req: VercelRequest): Promise<string | null> {
  const body = (req.body || {}) as {
    idToken?: string
    adminToken?: string
    gateKey?: string
  }
  // Secret access key is the OUTERMOST gate for the web admin surface.
  if (!(await isAdminGateOpen(body.gateKey))) return null
  const email = await verifyAdminEmail(body.idToken || '')
  if (!email) return null
  const claims = verifyAdminToken((body.adminToken || '').trim())
  if (!claims) return null
  if (claims.email.toLowerCase() !== email.toLowerCase()) return null
  return email
}

/* ──────────────────────────────────────────────────────────────
 *  STEP-UP authentication (per-action re-verification).
 *
 *  The 12h adminToken proves "this person logged in with a second
 *  factor at some point in the last 12h". That's enough to LOOK at
 *  data, but every MUTATION additionally requires a STEP-UP token:
 *  a short-lived (2 min) token minted ONLY by a fresh passkey
 *  (biometric) assertion. So even if an attacker somehow obtained a
 *  live adminToken, they could not change anything without also
 *  producing a fresh Face-ID / Touch-ID / Windows-Hello signature on
 *  one of the operator's registered devices. This is exactly the
 *  requirement: every admin action is "signed" by proof of a real,
 *  present admin — not just a one-time check at login.
 *
 *  Reusable within its 2-minute window (so a single logical save that
 *  fans out into two API calls doesn't prompt twice), then it expires
 *  and the next mutation prompts for a fresh biometric.
 * ────────────────────────────────────────────────────────────── */

const ADMIN_STEPUP_TTL_SECONDS = 2 * 60

interface AdminStepUpClaims {
  email: string
  use: 'admin-stepup'
  iat: number
  exp: number
}

function signStepUpToken(email: string): string {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + ADMIN_STEPUP_TTL_SECONDS
  const claims: AdminStepUpClaims = { email, use: 'admin-stepup', iat, exp }
  const header = b64urlEncode(
    Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT', use: 'admin-stepup' }),
    ),
  )
  const payload = b64urlEncode(Buffer.from(JSON.stringify(claims)))
  const sig = b64urlEncode(
    crypto
      .createHmac('sha256', tokenSecret())
      .update(`${header}.${payload}`)
      .digest(),
  )
  return `${header}.${payload}.${sig}`
}

function verifyStepUpToken(token: string): AdminStepUpClaims | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [h, p, s] = parts
    const expected = crypto
      .createHmac('sha256', tokenSecret())
      .update(`${h}.${p}`)
      .digest()
    const actual = b64urlDecode(s)
    if (expected.length !== actual.length) return null
    if (!crypto.timingSafeEqual(expected, actual)) return null
    const claims = JSON.parse(
      b64urlDecode(p).toString('utf8'),
    ) as AdminStepUpClaims
    if (claims.use !== 'admin-stepup') return null
    if (!claims.email || !ADMIN_EMAILS.includes(claims.email.toLowerCase())) {
      return null
    }
    const now = Math.floor(Date.now() / 1000)
    if (!claims.exp || claims.exp < now) return null
    return claims
  } catch {
    return null
  }
}

/** Gate for every admin MUTATION. Requires the full 2FA gate AND a
 *  fresh step-up token (≤2 min old, minted by a passkey assertion) for
 *  the SAME admin email. Returns the email, or null (caller 403s with
 *  error code 'stepup-required' so the client knows to re-prompt). */
async function verifyAdminStepUp(req: VercelRequest): Promise<string | null> {
  const email = await verifyAdmin2FA(req)
  if (!email) return null
  if (!hasFreshStepUp(req, email)) return null
  return email
}

/** True iff the request carries a fresh, valid step-up token bound to
 *  `email`. Assumes the caller already proved the full 2FA gate — this
 *  only checks the extra biometric factor. Used by verifyAdminStepUp
 *  and by passkey registration (gating ADDITIONAL enrollments). */
function hasFreshStepUp(req: VercelRequest, email: string): boolean {
  const body = (req.body || {}) as { stepUpToken?: string }
  const claims = verifyStepUpToken((body.stepUpToken || '').trim())
  return !!claims && claims.email.toLowerCase() === email.toLowerCase()
}

/** The secret-key "gate" was removed — /admin is now protected solely by
 *  Firebase auth + email 2FA + passkey step-up. Kept as an always-open
 *  no-op so the many call sites keep compiling; `gateKey` is ignored. */
async function isAdminGateOpen(_providedKey?: string): Promise<boolean> {
  return true
}

/* ──────────────────────────────────────────────────────────────
 *  Admin → Users tab. All gated by verifyAdmin2FA (Firebase admin
 *  idToken + email-code 2FA token + IP allowlist). These mirror the
 *  desktop firestore.ts admin helpers, but run server-side via the
 *  Admin SDK so the browser never holds a privileged Firestore
 *  session.
 * ────────────────────────────────────────────────────────────── */

/** Read all users + a uid→redeemed-key index in one shot. */
async function handleAdminListUsers(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const db = getDb()
  const [usersSnap, keysSnap] = await Promise.all([
    db.collection('users').get(),
    db.collection('productKeys').get(),
  ])

  const users = usersSnap.docs.map((d) => ({
    ...(d.data() as Record<string, unknown>),
    uid: d.id,
  }))

  // Whoever is only marked as blocked (from before a block also closed the sign-in, or by
  // the quota audit) is closed as soon as somebody looks at the list.
  const open = usersSnap.docs.filter((d) => {
    const u = d.data() as Record<string, unknown>
    return u.blocked === true && u.blockApplied !== true && !isSeatAdmin(String(u.email || ''), u)
  })
  await Promise.all(open.map((d) => applyBlock(d.id).catch((e) => console.error('[block] from the list:', d.id, e))))

  // uid → the key they've redeemed (for the Pro badge + key chip).
  const keysByUid: Record<string, unknown> = {}
  for (const k of keysSnap.docs) {
    const data = k.data() as { redeemedBy?: string | null }
    if (data.redeemedBy) {
      keysByUid[data.redeemedBy] = { ...(data as object), id: k.id }
    }
  }

  return res.status(200).json({ ok: true, users, keysByUid })
}

/**
 *  HARD-DELETE a user and everything tied to them, across every system:
 *  their R2 files, revision projects/rounds (+ notes), product keys (with
 *  best-effort PayPal cancellation), trial fingerprints, pending
 *  subscriptions, feedback, Drive integration, the user doc, and the
 *  Firebase Auth account.
 *
 *  DELIBERATELY KEPT: receipts + casualLedger. Those are tax records the
 *  business is legally required to retain — wiping them would break the
 *  עסקת אקראי / VAT reports. They're reported back as keptForTax.
 *
 *  Step-up gated (biometric) — irreversible + destructive. Each section is
 *  isolated so one failure can't abort the rest; a per-section error log
 *  comes back in the response.
 */
async function handleAdminDeleteUser(req: VercelRequest, res: VercelResponse) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as { uid?: string }
  const uid = String(body.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })

  const db = getDb()
  const summary: Record<string, number> = {}
  const errors: string[] = []

  // Look up email + deviceId (needed to find trial fingerprints) and role.
  let email = ''
  let deviceId = ''
  let role = ''
  try {
    const snap = await db.collection('users').doc(uid).get()
    const d = (snap.exists ? snap.data() : {}) as {
      email?: string
      deviceId?: string
      role?: string
    }
    email = String(d.email || '')
    deviceId = String(d.deviceId || '')
    role = String(d.role || '')
  } catch (e) {
    errors.push('user-read: ' + (e as Error).message)
  }

  // Never delete an admin/operator account, or yourself.
  if (role === 'admin' || (email && email.toLowerCase() === admin.toLowerCase())) {
    return res
      .status(400)
      .json({ ok: false, error: 'אי אפשר למחוק חשבון אדמין' })
  }

  // ── R2: everything under the user's prefix (videos + note media) ──
  try {
    const r2 = getBackupR2()
    let token: string | undefined
    let deleted = 0
    do {
      const listed = await r2.send(
        new ListObjectsV2Command({
          Bucket: BACKUP_BUCKET,
          Prefix: `${uid}/`,
          ContinuationToken: token,
        }),
      )
      for (const o of listed.Contents || []) {
        if (!o.Key) continue
        try {
          await r2.send(
            new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: o.Key }),
          )
          deleted += 1
        } catch {
          /* best effort */
        }
      }
      token = listed.IsTruncated ? listed.NextContinuationToken : undefined
    } while (token)
    summary.r2ObjectsDeleted = deleted
  } catch (e) {
    errors.push('r2: ' + (e as Error).message)
  }

  // ── Revision rounds (+ their notes subcollection) ──
  try {
    const rounds = await db
      .collection('revisionProjects')
      .where('ownerUid', '==', uid)
      .get()
    let n = 0
    for (const doc of rounds.docs) {
      try {
        const notes = await doc.ref.collection('notes').get()
        for (const note of notes.docs) await note.ref.delete()
      } catch {
        /* ignore */
      }
      await doc.ref.delete()
      n += 1
    }
    summary.revisionRoundsDeleted = n
  } catch (e) {
    errors.push('revisionProjects: ' + (e as Error).message)
  }

  // ── Revision groups ──
  try {
    const groups = await db
      .collection('revisionGroups')
      .where('ownerUid', '==', uid)
      .get()
    let n = 0
    for (const doc of groups.docs) {
      await doc.ref.delete()
      n += 1
    }
    summary.revisionGroupsDeleted = n
  } catch (e) {
    errors.push('revisionGroups: ' + (e as Error).message)
  }

  // ── Product keys — cancel active PayPal subs, then delete the keys ──
  try {
    // Held now, released earlier, or bought with this email and never entered
    // in the app — each may still be billing.
    const col = db.collection('productKeys')
    const found = await Promise.all([
      col.where('redeemedBy', '==', uid).get(),
      col.where('releasedFromUid', '==', uid).get(),
      ...(email ? [col.where('buyerEmail', '==', email).get()] : []),
    ])
    const docs = new Map(
      found
        .flatMap((s) => s.docs)
        .filter((d) => !d.data().redeemedBy || d.data().redeemedBy === uid)
        .map((d) => [d.id, d]),
    )
    let n = 0
    let cancelled = 0
    for (const doc of docs.values()) {
      const subs = billingSubsOf(doc.data() as KeyDoc)
      const left = await stopBillingOf([doc], 'account deleted by admin')
      if (left.length) {
        // Keep the key: it is the only record of who is being billed.
        errors.push(`paypal: subscription still billing ${left.join(', ')}`)
        await sendTelegramAlert(
          `🚨 חשבון נמחק אבל חברת הסליקה לא עצרה את המנוי שלו, והלקוח ימשיך להיות מחויב.\nמנוי: ${left.join(', ')}\nצריך לעצור אותו באתר של פייפאל.`,
        )
        continue
      }
      cancelled += subs.length
      await doc.ref.delete()
      n += 1
    }
    summary.productKeysDeleted = n
    summary.paypalSubsCancelled = cancelled
  } catch (e) {
    errors.push('productKeys: ' + (e as Error).message)
  }

  // ── Trial fingerprints — by uid field, plus the reconstructed ids ──
  try {
    let n = 0
    try {
      const byUid = await db
        .collection('trialFingerprints')
        .where('uid', '==', uid)
        .get()
      for (const doc of byUid.docs) {
        await doc.ref.delete()
        n += 1
      }
    } catch {
      /* ignore */
    }
    const san = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]/g, '_')
    const ids: string[] = []
    if (email) ids.push(`email_${san(email)}`)
    if (deviceId) ids.push(`device_${san(deviceId)}`)
    for (const id of ids) {
      try {
        const d = await db.collection('trialFingerprints').doc(id).get()
        if (d.exists) {
          await d.ref.delete()
          n += 1
        }
      } catch {
        /* ignore */
      }
    }
    summary.trialFingerprintsDeleted = n
  } catch (e) {
    errors.push('trialFingerprints: ' + (e as Error).message)
  }

  // ── Pending subscriptions linked to this user ──
  try {
    const pend = await db
      .collection('pendingSubscriptions')
      .where('linkToUid', '==', uid)
      .get()
    let n = 0
    for (const doc of pend.docs) {
      await doc.ref.delete()
      n += 1
    }
    summary.pendingSubscriptionsDeleted = n
  } catch (e) {
    errors.push('pendingSubscriptions: ' + (e as Error).message)
  }

  // ── Feedback / reports submitted by this user ──
  try {
    const fb = await db.collection('feedback').where('userId', '==', uid).get()
    let n = 0
    for (const doc of fb.docs) {
      await doc.ref.delete()
      n += 1
    }
    summary.feedbackDeleted = n
  } catch (e) {
    errors.push('feedback: ' + (e as Error).message)
  }

  // ── Google Drive integration (users/{uid}/integrations/*) ──
  try {
    const integ = await db
      .collection('users')
      .doc(uid)
      .collection('integrations')
      .get()
    let n = 0
    for (const doc of integ.docs) {
      await doc.ref.delete()
      n += 1
    }
    summary.integrationsDeleted = n
  } catch (e) {
    errors.push('integrations: ' + (e as Error).message)
  }

  // ── The user document itself, and its ban ──
  try {
    await db.collection('bans').doc(uid).delete()
    await db.collection('users').doc(uid).delete()
    summary.userDocDeleted = 1
  } catch (e) {
    errors.push('userDoc: ' + (e as Error).message)
  }

  // ── Firebase Auth account ──
  try {
    const { getAuth } = await import('firebase-admin/auth')
    await getAuth(getFirebase()).deleteUser(uid)
    summary.authUserDeleted = 1
  } catch (e) {
    const msg = (e as Error).message || ''
    if (/no user record|not-found|user-not-found/i.test(msg)) {
      summary.authUserDeleted = 0
    } else {
      errors.push('auth: ' + msg)
    }
  }

  return res.status(200).json({
    ok: true,
    uid,
    email,
    summary,
    keptForTax: ['receipts', 'casualLedger'],
    errors,
  })
}

/* ══════════════════════════════════════════════════════════════════
 *  BLOCKING AN ACCOUNT
 *
 *  `users/{uid}.blocked` is what the app listens to, so it locks within seconds.
 *  By itself it is only a note that every reader has to respect, so a block also:
 *    1. disables the sign-in at Google and ends every session. From then on nobody
 *       gets a token for the account, whatever program asks for it.
 *    2. keeps a `bans/{uid}` doc with the account's computers and its address, so a
 *       new account on the same computer, or the same mailbox written differently,
 *       is refused (handleDeviceClaim, sign-up, trial, model key, purchase).
 *  `blockApplied` says both were done. The nightly job finishes whatever wasn't,
 *  which also covers the accounts that the quota audit blocks.
 * ══════════════════════════════════════════════════════════════════ */
const BLOCKED_TEXT = 'החשבון שלך הושבת. פנה למנהל המערכת לבירור.'

/** One mailbox, one spelling: Gmail ignores dots, and most ignore what is after a plus. */
function mailboxOf(email: string): string {
  const [name = '', domain = ''] = email.toLowerCase().trim().split('@')
  const gmail = domain === 'gmail.com' || domain === 'googlemail.com'
  const base = name.split('+')[0]
  return `${gmail ? base.replace(/\./g, '') : base}@${gmail ? 'gmail.com' : domain}`
}

/** The ban on this computer or mailbox that belongs to ANOTHER account, if any. */
async function banOf(q: { deviceId?: string; email?: string }, uid = ''): Promise<{ uid: string; email: string } | null> {
  const bans = getDb().collection('bans')
  const found = await Promise.all([
    q.deviceId ? bans.where('devices', 'array-contains', q.deviceId).limit(5).get() : null,
    q.email ? bans.where('mailbox', '==', mailboxOf(q.email)).limit(5).get() : null,
  ])
  const hit = found.flatMap((x) => x?.docs ?? []).find((d) => d.id !== uid)
  return hit ? { uid: hit.id, email: String(hit.data().email || '') } : null
}

async function applyBlock(uid: string): Promise<void> {
  const db = getDb()
  const ref = db.collection('users').doc(uid)
  const user = ((await ref.get()).data() as Record<string, unknown>) || {}
  const { getAuth } = await import('firebase-admin/auth')
  const auth = getAuth(getFirebase())
  try {
    await auth.updateUser(uid, { disabled: true })
    await auth.revokeRefreshTokens(uid)
  } catch (e) {
    if ((e as { code?: string }).code !== 'auth/user-not-found') throw e
  }
  const trials = await db.collection('trialFingerprints').where('uid', '==', uid).get()
  const devices = [
    ...Object.keys(seatDevicesOf(user)),
    String(user.deviceId || ''),
    ...trials.docs.map((d) => String(d.data().deviceId || '')),
  ].filter((x) => x.length >= 16)
  const email = String(user.email || '').toLowerCase()
  await db.collection('bans').doc(uid).set({
    uid,
    email,
    mailbox: email ? mailboxOf(email) : '',
    devices: [...new Set(devices)],
    at: new Date().toISOString(),
  })
  await ref.update({ blockApplied: true })
}

async function liftBlock(uid: string): Promise<void> {
  const { getAuth } = await import('firebase-admin/auth')
  try {
    await getAuth(getFirebase()).updateUser(uid, { disabled: false })
  } catch (e) {
    if ((e as { code?: string }).code !== 'auth/user-not-found') throw e
  }
  await getDb().collection('bans').doc(uid).delete()
}

/** A block doesn't stop the payments, and whoever is locked out can't stop them. */
async function tellIfStillPaying(uid: string, email: string): Promise<number> {
  const snap = await getDb().collection('productKeys').where('redeemedBy', '==', uid).limit(50).get()
  const live = snap.docs.filter((d) => d.data().subscriptionId && d.data().subscriptionStatus === 'active').length
  if (live) {
    await sendTelegramAlert(
      `⚠️ ${email || uid} נחסם, אבל יש לו מנוי פעיל והחיוב ממשיך.\nהוא כבר לא יכול להיכנס ולבטל בעצמו. לביטול: פאנל הניהול, מנויים.`,
    )
  }
  return live
}

async function handleAdminSetUserBlocked(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string; blocked?: boolean }
  const uid = String(body.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  const ref = getDb().collection('users').doc(uid)
  const snap = await ref.get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'המשתמש לא נמצא' })
  const user = snap.data() as Record<string, unknown>
  const email = String(user.email || '')
  if (body.blocked !== true) {
    // The door first: if it fails, the account is still marked as blocked.
    await liftBlock(uid)
    await ref.update({ blocked: false, blockApplied: false })
    return res.status(200).json({ ok: true })
  }
  if (isSeatAdmin(email, user)) {
    return res.status(400).json({ ok: false, error: 'אי אפשר לחסום חשבון מנהל' })
  }
  await ref.update({ blocked: true, blockApplied: false, blockedAt: new Date().toISOString() })
  try {
    await applyBlock(uid)
  } catch (e) {
    console.error('[block] not finished:', uid, e)
    return res.status(502).json({ ok: false, error: 'המשתמש סומן כחסום, אבל הכניסה שלו עוד לא הושבתה. נסו שוב. אם זה לא יצליח, זה יושלם לבד בלילה.' })
  }
  return res.status(200).json({ ok: true, stillPaying: await tellIfStillPaying(uid, email).catch(() => 0) })
}

/** action=enforce-blocks (the nightly job) → finishes blocks that are only marked. A block
 *  is lifted only in the panel, which removes the ban too: where the mark is gone and the
 *  ban is not, somebody else removed it, so it is put back and the owner is told. */
async function handleEnforceBlocks(req: VercelRequest, res: VercelResponse) {
  const secret = process.env.CRON_SECRET || ''
  const got = Buffer.from(String(req.headers.authorization || ''))
  const want = Buffer.from(`Bearer ${secret}`)
  if (!secret || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const db = getDb()
  const blocked = (await db.collection('users').where('blocked', '==', true).get()).docs
  let applied = 0
  let restored = 0
  const failed: string[] = []
  for (const d of blocked) {
    const u = d.data() as Record<string, unknown>
    if (u.blockApplied === true || isSeatAdmin(String(u.email || ''), u)) continue
    try {
      await applyBlock(d.id)
      applied++
      await tellIfStillPaying(d.id, String(u.email || ''))
    } catch (e) {
      console.error('[block] nightly:', d.id, e)
      failed.push(String(u.email || d.id))
    }
  }
  const marked = new Set(blocked.map((d) => d.id))
  for (const b of (await db.collection('bans').get()).docs) {
    if (marked.has(b.id)) continue
    const ref = db.collection('users').doc(b.id)
    if (!(await ref.get()).exists) continue // the account is gone, its computers stay refused
    const email = String(b.data().email || b.id)
    try {
      await ref.update({ blocked: true })
      await applyBlock(b.id)
      restored++
      await sendTelegramAlert(`🚨 הסימון "חסום" של ${email} נמחק שלא דרך הפאנל. החסימה הוחזרה.`)
    } catch (e) {
      console.error('[block] nightly, restoring:', b.id, e)
      failed.push(email)
    }
  }
  if (failed.length) await sendTelegramAlert(`🚨 חסימה שלא הושלמה עבור: ${failed.join(', ')}`)
  return res.status(200).json({ ok: true, applied, restored, failed: failed.length })
}

async function handleAdminSetUserRole(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string; role?: string }
  const uid = String(body.uid || '').trim()
  const role = body.role === 'admin' ? 'admin' : 'user'
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  await getDb().collection('users').doc(uid).update({ role })
  return res.status(200).json({ ok: true })
}

/** Storage backend for the Revisions feature, per user:
 *    'r2'    → our Cloudflare R2 (the new system; default)
 *    'drive' → Google Drive (the original system)
 *  Controls which upload path the user's client takes; existing rounds
 *  keep working either way (each round knows its own backend). */
async function handleAdminSetUserStorage(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string; storageBackend?: string }
  const uid = String(body.uid || '').trim()
  const storageBackend = body.storageBackend === 'drive' ? 'drive' : 'r2'
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  await getDb().collection('users').doc(uid).update({ storageBackend })
  return res.status(200).json({ ok: true })
}

/** Detach a key from an account WITHOUT erasing that it was ever held.
 *
 *  The old write nulled redeemedAt along with the holder, so a spent key read
 *  as "לא מומש" in the panel and nothing recorded who released it or when — a
 *  key linked by an admin and later released by "set to free" became
 *  indistinguishable from one nobody had ever used. The holder is still
 *  cleared (that's what removes access); the history is kept beside it. */
function releaseKeyFields(
  current: Record<string, unknown>,
  uid: string,
  adminEmail: string,
  reason: string,
): Record<string, unknown> {
  return {
    redeemedBy: null,
    redeemedByEmail: null,
    // redeemedAt is deliberately left untouched.
    releasedAt: new Date().toISOString(),
    releasedByAdmin: adminEmail,
    releasedFromUid: uid,
    releasedFromEmail: (current.redeemedByEmail as string | null | undefined) ?? null,
    releaseReason: reason,
  }
}

/** Free/Pro flip. On demote to free we ALSO release every product
 *  key this user redeemed + reject any active trial — otherwise the
 *  demotion is cosmetic (key/trial would still grant Pro). Mirrors
 *  setUserSubscription in the desktop firestore.ts. */
async function handleAdminSetUserSubscription(
  req: VercelRequest,
  res: VercelResponse,
) {
  const adminEmail = await verifyAdminStepUp(req)
  if (!adminEmail) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string; subscription?: string }
  const uid = String(body.uid || '').trim()
  // Any of the four tiers; anything unknown → 'free'.
  const sub = (['free', 'basic', 'pro', 'ultra'] as const).includes(
    String(body.subscription) as 'free' | 'basic' | 'pro' | 'ultra',
  )
    ? (String(body.subscription) as 'free' | 'basic' | 'pro' | 'ultra')
    : 'free'
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  const db = getDb()

  if (sub === 'free') {
    const held = await db.collection('productKeys').where('redeemedBy', '==', uid).get()
    if ((await stopBillingOf(held.docs, 'Set to free by admin')).length) {
      return res.status(502).json({ ok: false, error: STILL_BILLING })
    }
    try {
      const keysSnap = held
      await Promise.all(
        keysSnap.docs.map((k) =>
          k.ref.update(
            releaseKeyFields(k.data(), uid, String(adminEmail), 'admin-set-free'),
          ),
        ),
      )
    } catch (err) {
      console.warn('[admin] release keys on demote failed:', err)
    }
  }

  const patch: Record<string, unknown> = { subscription: sub }
  if (sub === 'free') patch.trialStatus = 'rejected'
  await db.collection('users').doc(uid).update(patch)
  return res.status(200).json({ ok: true })
}

async function handleAdminClearUserDevice(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string }
  const uid = String(body.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  await getDb()
    .collection('users')
    .doc(uid)
    .update({ deviceId: null, deviceLockedAt: null })
  return res.status(200).json({ ok: true })
}

/** Manually grant a trial (the "ניסיון" plan chip). Demote a Pro
 *  user to free first so the trial state is actually visible. */
async function handleAdminApproveTrial(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as {
    uid?: string
    days?: number
    demoteFirst?: boolean
  }
  const uid = String(body.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  const days = Math.max(1, Math.min(365, Math.floor(Number(body.days) || 7)))
  const db = getDb()

  if (body.demoteFirst) {
    const held = await db.collection('productKeys').where('redeemedBy', '==', uid).get()
    if ((await stopBillingOf(held.docs, 'Moved to a trial by admin')).length) {
      return res.status(502).json({ ok: false, error: STILL_BILLING })
    }
    await db
      .collection('users')
      .doc(uid)
      .update({ subscription: 'free' })
      .catch(() => undefined)
    // Also release any redeemed product keys — otherwise a user who is
    // Pro via a key (not via subscription:'pro') would keep Pro access
    // and the trial would be silently masked.
    try {
      const keysSnap = await db
        .collection('productKeys')
        .where('redeemedBy', '==', uid)
        .get()
      await Promise.all(
        keysSnap.docs.map((k) =>
          k.ref.update(
            releaseKeyFields(k.data(), uid, String(admin), 'admin-trial-demote'),
          ),
        ),
      )
    } catch (err) {
      console.warn('[admin] release keys on trial-demote failed:', err)
    }
  }

  const now = new Date()
  const expires = new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
  await db.collection('users').doc(uid).update({
    trialStatus: 'approved',
    trialApprovedAt: now.toISOString(),
    trialExpiresAt: expires.toISOString(),
    trialApprovedBy: admin,
  })
  return res.status(200).json({ ok: true })
}

async function handleAdminRevokeTrial(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string }
  const uid = String(body.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  // Keep trialExpiresAt for the audit trail, just flip the status.
  await getDb().collection('users').doc(uid).update({ trialStatus: 'rejected' })
  return res.status(200).json({ ok: true })
}

/**
 * Admin → "ניסיון 7 יום" tab. FULL reset of a user's trial eligibility so
 * they can take a fresh 7-day trial again. Unlike revoke (which only flips the
 * status), this also DELETES the user's trial fingerprints — both the
 * email_* doc AND the device_* doc tied to this uid — because start-trial
 * blocks on either fingerprint existing. Used when support clears a trial for
 * a user (e.g. they got blocked by an old account on the same machine).
 */
async function handleAdminResetTrial(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string }
  const uid = String(body.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  const db = getDb()

  // Delete every trial fingerprint owned by this uid (email_* + device_*).
  const fpSnap = await db
    .collection('trialFingerprints')
    .where('uid', '==', uid)
    .get()
  const batch = db.batch()
  fpSnap.docs.forEach((d) => batch.delete(d.ref))
  // Clear the user's trial state so the on-trial / already-used gates pass.
  batch.update(db.collection('users').doc(uid), {
    trialStatus: 'none',
    trialExpiresAt: null,
    trialRequestedAt: null,
    trialApprovedAt: null,
  })
  await batch.commit()

  return res
    .status(200)
    .json({ ok: true, fingerprintsDeleted: fpSnap.size })
}

/* ──────────────────────────────────────────────────────────────
 *  Device-check (support tool). Lets support figure out whether a
 *  machine already has an account that took a trial — for users who
 *  forgot they made an account on the same computer and can't
 *  understand why they get no free trial on a new account.
 *
 *  Flow: admin generates a one-time code (admin-device-check-create),
 *  sends the link https://www.framelineapp.com/device-check/<code> to the user.
 *  The link opens the desktop app (dmplus:// protocol) OR the user
 *  pastes the code into the app manually. The app reports its device
 *  signature (device-check-report, public). The server looks up the
 *  device fingerprint and records which account (if any) already took
 *  a trial on that machine. Admin polls admin-device-check-get.
 * ────────────────────────────────────────────────────────────── */

/** Human-typeable one-time code, e.g. "K7Q2M-9XPRT". Avoids
 *  ambiguous chars (no I/O/0/1). Valid as a Firestore doc id. */
function genDeviceCheckCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.randomBytes(10)
  let s = ''
  for (let i = 0; i < 10; i++) s += alphabet[bytes[i] % alphabet.length]
  return `${s.slice(0, 5)}-${s.slice(5)}`
}

/* ──────────────────────────────────────────────────────────────
 *  Remote SYSTEM CHECK (support). Same rails as device-check: admin
 *  mints a one-time code + link (https://www.framelineapp.com/system-check/<code>),
 *  sends it to the user. The link opens the desktop app (dmplus://
 *  system-check?code=…), which runs a full component diagnostic and
 *  POSTs the results back (syscheck-report, public, code-gated). Admin
 *  polls admin-syscheck-get and sees exactly what works / what doesn't.
 * ────────────────────────────────────────────────────────────── */
async function handleAdminSyscheckCreate(
  req: VercelRequest,
  res: VercelResponse,
) {
  const adminEmail = await verifyAdminStepUp(req)
  if (!adminEmail) return res.status(403).json({ ok: false, error: 'forbidden' })
  const code = genDeviceCheckCode()
  const now = new Date()
  // 24h window — support may email the user and wait for them to act.
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000)
  await getDb()
    .collection('systemChecks')
    .doc(code)
    .set({
      code,
      createdAt: now.toISOString(),
      createdBy: adminEmail,
      expiresAt: expiresAt.toISOString(),
      status: 'pending',
    })
  return res.status(200).json({
    ok: true,
    code,
    url: `${WEBSITE_BASE}/system-check/${code}`,
    expiresAt: expiresAt.toISOString(),
  })
}

// ── System-check log files: stored in Cloudflare R2 (NOT Firestore/DB) and
// purged after 1 hour. The Firestore doc keeps only the small results+meta
// and the list of R2 keys.
const SYSCHECK_LOG_PREFIX = 'syscheck-logs/'
const SYSCHECK_LOG_TTL_MS = 60 * 60 * 1000 // 1 hour

/** Delete any syscheck log objects older than 1 hour. Best-effort, called
 *  opportunistically on every report/get so logs never linger past the TTL
 *  even without a dedicated cron. */
async function purgeStaleSyscheckLogs(): Promise<void> {
  try {
    const r2 = getBackupR2()
    const cutoff = Date.now() - SYSCHECK_LOG_TTL_MS
    let token: string | undefined
    do {
      const list = await r2.send(
        new ListObjectsV2Command({
          Bucket: BACKUP_BUCKET,
          Prefix: SYSCHECK_LOG_PREFIX,
          ContinuationToken: token,
        }),
      )
      for (const o of list.Contents || []) {
        if (o.Key && o.LastModified && o.LastModified.getTime() < cutoff) {
          await r2
            .send(new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: o.Key }))
            .catch(() => {})
        }
      }
      token = list.IsTruncated ? list.NextContinuationToken : undefined
    } while (token)
  } catch {
    /* R2 unavailable — ignore, logs will be purged on a later call */
  }
}

/** Upload one log tail to R2 and return its key. */
async function putSyscheckLog(
  code: string,
  name: string,
  content: string,
): Promise<string> {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_')
  const key = `${SYSCHECK_LOG_PREFIX}${code}/${safe}`
  await getBackupR2().send(
    new PutObjectCommand({
      Bucket: BACKUP_BUCKET,
      Key: key,
      Body: content,
      ContentType: 'text/plain; charset=utf-8',
    }),
  )
  return key
}

/** Fetch the stored log tails from R2 (returns {} if already purged). */
async function getSyscheckLogs(
  logKeys: Record<string, string>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const r2 = getBackupR2()
  for (const [name, key] of Object.entries(logKeys)) {
    try {
      const obj = await r2.send(
        new GetObjectCommand({ Bucket: BACKUP_BUCKET, Key: key }),
      )
      out[name] = await (
        obj.Body as { transformToString: () => Promise<string> }
      ).transformToString()
    } catch {
      /* purged or missing — skip */
    }
  }
  return out
}

async function handleAdminSyscheckGet(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { code?: string }
  const code = String(body.code || (req.query.code as string) || '')
    .trim()
    .toUpperCase()
  if (!code) return res.status(400).json({ ok: false, error: 'code' })
  const snap = await getDb().collection('systemChecks').doc(code).get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'not-found' })
  const data = snap.data() as { logKeys?: Record<string, string> }
  // Log files live in R2, not the DB — fetch them on demand for viewing.
  const logs =
    data.logKeys && Object.keys(data.logKeys).length
      ? await getSyscheckLogs(data.logKeys)
      : {}
  void purgeStaleSyscheckLogs()
  return res
    .status(200)
    .json({ ok: true, check: { id: snap.id, ...snap.data(), logs } })
}

/** PUBLIC — the desktop app posts its diagnostic here. Gated only by a
 *  valid, unexpired, admin-issued code (single-purpose, 24h TTL). Stores
 *  the results + machine meta for the admin to read; returns nothing
 *  sensitive. */
/**
 * action=support-code-identify → what IS this code, and is it still good?
 *
 * Support hands out three different codes — a system check, a device check
 * and a live session — and two of them are minted from the same generator, so
 * they are indistinguishable by looking at them. The app used to assume that
 * anything typed into the support box was a system check, and then find out
 * otherwise only after running three and a half minutes of diagnostics. This
 * answers both questions BEFORE anything starts.
 *
 * Reads only. It never consumes a code, never starts a flow, and never
 * reports anything about the machine — so calling it is always safe.
 *
 * Signed-in and rate-limited, because "tell me whether this code exists" is
 * otherwise a way to hunt for live codes by guessing.
 */
async function handleSupportCodeIdentify(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as { code?: string; idToken?: string }
  const who = await seatVerifyUser(body)
  if (!who) return res.status(401).json({ ok: false, error: 'unauthorized' })
  if (!(await tryRateLimit(`code-identify_${who.uid}`, 20, 10 * 60))) {
    return res
      .status(429)
      .json({ ok: false, error: 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.' })
  }
  const code = String(body.code || '').trim().toUpperCase()
  if (!code) return res.status(400).json({ ok: false, error: 'קוד חסר' })

  const db = getDb()
  const expired = (v: unknown) => {
    const t = Date.parse(String(v ?? ''))
    return Number.isFinite(t) && t < Date.now()
  }

  // System check — single-use, so "already used" is its own answer.
  const sys = await db.collection('systemChecks').doc(code).get()
  if (sys.exists) {
    const d = sys.data() as { expiresAt?: string; status?: string; used?: boolean }
    return res.status(200).json({
      ok: true,
      kind: 'system-check',
      status: expired(d.expiresAt)
        ? 'expired'
        : d.used || d.status === 'done'
          ? 'used'
          : 'ok',
    })
  }

  const dev = await db.collection('deviceChecks').doc(code).get()
  if (dev.exists) {
    const d = dev.data() as { expiresAt?: string }
    return res
      .status(200)
      .json({ ok: true, kind: 'device-check', status: expired(d.expiresAt) ? 'expired' : 'ok' })
  }

  // Live session codes have no expiry — they end when the operator stops
  // them, and a stopped session can't be joined.
  const sup = await db.collection('supportSessions').doc(code).get()
  if (sup.exists) {
    const d = sup.data() as { status?: string; purged?: boolean }
    return res.status(200).json({
      ok: true,
      kind: 'support',
      status: d.purged || d.status === 'stopped' ? 'expired' : 'ok',
    })
  }

  return res.status(200).json({ ok: true, kind: 'unknown', status: 'unknown' })
}

async function handleSyscheckReport(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as {
    code?: string
    results?: unknown
    meta?: unknown
    logs?: unknown
  }
  const code = String(body.code || '').trim().toUpperCase()
  if (!code) return res.status(400).json({ ok: false, error: 'קוד חסר' })
  const ref = getDb().collection('systemChecks').doc(code)
  const snap = await ref.get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'קוד לא קיים' })
  const data = snap.data() as { expiresAt?: string; status?: string; used?: boolean }
  if (data.expiresAt && Date.parse(data.expiresAt) < Date.now()) {
    return res.status(410).json({ ok: false, error: 'הקוד פג תוקף' })
  }
  // Single-use: once a check has been reported the link is dead.
  if (data.used || data.status === 'done') {
    return res.status(409).json({ ok: false, error: 'הקוד כבר נוצל. בקש קישור חדש' })
  }
  // Cap the stored payload defensively (results is a small array).
  const results = Array.isArray(body.results) ? body.results.slice(0, 60) : []
  const meta =
    body.meta && typeof body.meta === 'object' ? body.meta : {}
  // Log files → Cloudflare R2 (NOT the DB). Cap each tail, store only the
  // R2 keys in Firestore. R2 objects are purged after 1 hour.
  const logKeys: Record<string, string> = {}
  if (body.logs && typeof body.logs === 'object') {
    for (const [name, v] of Object.entries(body.logs as Record<string, unknown>)) {
      if (typeof v !== 'string' || !v) continue
      try {
        logKeys[name] = await putSyscheckLog(code, name, v.slice(-40000))
      } catch {
        /* R2 upload failed — skip this log, keep the rest of the report */
      }
    }
  }
  await ref.set(
    {
      status: 'done',
      used: true,
      reportedAt: new Date().toISOString(),
      results,
      meta,
      logKeys,
    },
    { merge: true },
  )
  // Opportunistic cleanup of any logs older than the 1-hour TTL.
  void purgeStaleSyscheckLogs()
  return res.status(200).json({ ok: true })
}

async function handleAdminDeviceCheckCreate(
  req: VercelRequest,
  res: VercelResponse,
) {
  const adminEmail = await verifyAdminStepUp(req)
  if (!adminEmail) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const code = genDeviceCheckCode()
  const now = new Date()
  // 60-minute window — long enough to email the user and have them act.
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000)
  await getDb()
    .collection('deviceChecks')
    .doc(code)
    .set({
      code,
      createdAt: now.toISOString(),
      createdBy: adminEmail,
      expiresAt: expiresAt.toISOString(),
      status: 'pending',
    })
  return res.status(200).json({
    ok: true,
    code,
    url: `${WEBSITE_BASE}/device-check/${code}`,
    expiresAt: expiresAt.toISOString(),
  })
}

async function handleAdminDeviceCheckGet(
  req: VercelRequest,
  res: VercelResponse,
) {
  // Read-only poll (every few seconds) — gate with the normal admin
  // 2FA session, NOT step-up, so it doesn't re-prompt a passkey on
  // every poll. The create action above is the step-up'd mutation.
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { code?: string }
  const code = String(body.code || (req.query.code as string) || '')
    .trim()
    .toUpperCase()
  if (!code) return res.status(400).json({ ok: false, error: 'code' })
  const snap = await getDb().collection('deviceChecks').doc(code).get()
  if (!snap.exists) {
    return res.status(404).json({ ok: false, error: 'not-found' })
  }
  return res.status(200).json({ ok: true, check: { id: snap.id, ...snap.data() } })
}

/**
 * PUBLIC — the desktop app calls this (it is NOT an admin). It is
 * gated by possession of a valid, unexpired code (admin-issued,
 * single-purpose, 60-min TTL). It records the reporting machine's
 * device signature and resolves whether any account already took a
 * trial on that machine. The matched account is NEVER returned to
 * the caller — only stored for the admin to read.
 */
/* ══════════════════════════════════════════════════════════════════
 *  DEVICE SEATS — how many computers one account may use at once.
 *
 *  A "seat" is claimed by a machine's frozen hardware signature on its first
 *  sign-in and is released ONLY deliberately (by the user behind an emailed
 *  code, or by the admin). Nothing expires on its own — a formatted machine
 *  keeps its seat until someone frees it.
 *
 *  Allowance = tier (free/basic 1, pro 2, ultra 3) + users/{uid}.extraDeviceSeats
 *  (admin-granted, ADDITIVE so it survives plan changes).
 *
 *  Storage is a MAP on the user doc (`devices`), not a subcollection: the cap is
 *  a handful of entries, so one doc read yields both entitlement and devices,
 *  and — because the desktop already holds a live onSnapshot on its user doc —
 *  revoking a device kicks that machine within seconds at ZERO extra cost.
 *
 *  Downgrades need no cleanup: the seats that survive are the EARLIEST-claimed
 *  ones, computed on read (`activeSeatIds`). Re-upgrading restores the rest.
 *
 *  This mirrors src/lib/tiers.ts in the desktop repo — keep the two in sync.
 * ══════════════════════════════════════════════════════════════════ */
type SeatTier = 'free' | 'basic' | 'pro' | 'ultra'
const SEAT_TIER_ORDER: readonly SeatTier[] = ['free', 'basic', 'pro', 'ultra']
const TIER_DEVICE_SEATS: Record<SeatTier, number> = { free: 1, basic: 1, pro: 2, ultra: 3 }
interface SeatDevice {
  claimedAt: string
  lastSeenAt?: string
  platform?: string
  appVersion?: string
  model?: string
  /** Barred from this account: frees the seat AND is refused on sign-in. The
   *  entry is kept (not deleted) so the ban survives — deleting it would let
   *  the machine simply claim a free seat again. */
  blocked?: boolean
  blockedAt?: string
}
type SeatDeviceMap = Record<string, SeatDevice>

function seatNormTier(v: unknown): SeatTier {
  if (v === true) return 'pro'
  const t = String(v ?? '').toLowerCase()
  return (SEAT_TIER_ORDER as readonly string[]).includes(t) ? (t as SeatTier) : 'free'
}
function seatMaxTier(a: SeatTier, b: SeatTier): SeatTier {
  return SEAT_TIER_ORDER.indexOf(a) >= SEAT_TIER_ORDER.indexOf(b) ? a : b
}
/** Seat holders, oldest claim first — everything past `seats` is locked out. */
function activeSeatIds(devices: SeatDeviceMap | undefined, seats: number): string[] {
  // Blocked machines drop out BEFORE the cap, so a block really does free the
  // seat rather than parking it.
  return Object.entries(devices || {})
    .filter(([, d]) => !d?.blocked)
    .sort((a, b) => {
      const ta = Date.parse(a[1]?.claimedAt || '') || 0
      const tb = Date.parse(b[1]?.claimedAt || '') || 0
      return ta - tb || a[0].localeCompare(b[0])
    })
    .slice(0, Math.max(0, seats))
    .map(([id]) => id)
}
/** Legacy accounts stored ONE `deviceId`. Fold it in as the first seat so the
 *  migration to seats never locks an existing user out of their own machine. */
function seatDevicesOf(u: Record<string, unknown>): SeatDeviceMap {
  const map = (u.devices as SeatDeviceMap) || {}
  if (Object.keys(map).length > 0) return map
  const legacy = String(u.deviceId || '')
  if (!legacy) return {}
  return {
    [legacy]: {
      claimedAt: String(u.deviceLockedAt || new Date(0).toISOString()),
      lastSeenAt: String(u.deviceLockedAt || ''),
    },
  }
}

async function seatBetaOn(): Promise<boolean> {
  try {
    const snap = await getDb().collection('appConfig').doc('global').get()
    return snap.exists && snap.data()?.betaMode === true
  } catch {
    return false
  }
}

/** Effective tier for seat purposes (mirrors the desktop resolveTier). */
async function resolveSeatTier(
  uid: string,
  email: string,
  user: Record<string, unknown>,
): Promise<SeatTier> {
  if (await seatBetaOn()) return 'ultra'
  if (user.role === 'admin' || ADMIN_EMAILS.includes((email || '').toLowerCase())) return 'ultra'
  let t: SeatTier = seatNormTier(user.subscription)
  try {
    const keys = await getDb()
      .collection('productKeys')
      .where('redeemedBy', '==', uid)
      .limit(20)
      .get()
    for (const doc of keys.docs) {
      const k = doc.data() as { tier?: string; expiresAt?: string; subscriptionStatus?: string }
      const exp = k.expiresAt ? Date.parse(k.expiresAt) : NaN
      const live =
        !k.expiresAt ||
        !Number.isFinite(exp) ||
        exp > Date.now() ||
        (k.subscriptionStatus === 'active' && Date.now() - exp <= 24 * 60 * 60 * 1000)
      if (live) t = seatMaxTier(t, seatNormTier(k.tier || 'pro'))
    }
  } catch {
    /* fail-closed: no key credit on error */
  }
  // NOTE: a trial deliberately does NOT raise the seat count. It unlocks Pro
  // FEATURES, but a 7-day trial is worth exactly one computer — otherwise a
  // free account could be used on two machines for a week at a time. So the
  // seat tier is the PAID standing only (subscription + redeemed key); a
  // trial-only user stays 'free' here, which is 1 seat.
  return t
}

/** Admin-granted extra seats, READ DEFENSIVELY.
 *
 *  The Firestore `allow create` rule for users/{uid} constrains role,
 *  subscription, blocked and the trial fields — but does NOT forbid extra
 *  properties, so a modified client could plant `extraDeviceSeats` in the very
 *  first write of its own user document. The rules are the real fix; this hard
 *  ceiling means that even if one slips through, the blast radius is a couple of
 *  seats rather than an unlimited licence. */
const MAX_EXTRA_SEATS = 20
function seatExtras(user: Record<string, unknown>): number {
  const n = Math.floor(Number(user.extraDeviceSeats) || 0)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(MAX_EXTRA_SEATS, n)
}

function isSeatAdmin(email: string, user: Record<string, unknown>): boolean {
  return user.role === 'admin' || ADMIN_EMAILS.includes((email || '').toLowerCase())
}

/** Identify the caller from EITHER credential the two surfaces carry: the
 *  desktop app holds a Firebase ID token, while the website's personal area
 *  holds the session JWT it exchanged at sign-in. Both prove the same thing —
 *  which account is asking — so both are accepted. */
async function seatVerifyUser(body: {
  idToken?: string
  sessionToken?: string
}): Promise<{ uid: string; email: string } | null> {
  if (body.sessionToken) {
    const claims = verifySessionToken(String(body.sessionToken).trim())
    if (claims?.uid && claims.email) {
      // The session is ours and lives a day, so whether the account is still open is asked.
      const { getAuth } = await import('firebase-admin/auth')
      const open = await getAuth(getFirebase()).getUser(claims.uid).then((u) => !u.disabled, () => false)
      return open ? { uid: claims.uid, email: String(claims.email).toLowerCase().trim() } : null
    }
  }
  if (body.idToken) {
    try {
      const { getAuth } = await import('firebase-admin/auth')
      // checkRevoked=true: these calls gate entitlement and can free a seat, so
      // a token from a session that was signed out or disabled must not work.
      const dec = await getAuth(getFirebase()).verifyIdToken(String(body.idToken), true)
      return { uid: dec.uid, email: (dec.email || '').toLowerCase().trim() }
    } catch {
      return null
    }
  }
  return null
}

/* ══════════════════════════════════════════════════════════════════
 *  ACCOUNT PREFERENCES — the authored settings that follow a user
 *  between their computers.
 *
 *  Scope (round 1): sort rules, the transcription glossary + term packs,
 *  price lists, and saved quotes. Deliberately NOT here: anything naming a
 *  place on one machine (watch folder, editor path, project paths) or chosen
 *  for that machine's hardware — syncing those would hand a Windows path to a
 *  Mac and break the app.
 *
 *  Sync is INCREMENTAL, never a blob overwrite. Lists merge per item by
 *  timestamp with tombstones for deletions, because the obvious design —
 *  "push my whole local list" — silently destroys work: open the desktop after
 *  saving a quote on the laptop and its older list would wipe the new draft.
 * ══════════════════════════════════════════════════════════════════ */
const PREFS_MAX_ITEMS = 200
const PREFS_MAX_ITEM_BYTES = 96 * 1024
const PREFS_MAX_BODY_BYTES = 700 * 1024

interface PrefItem {
  data: unknown
  updatedAt: number
}
interface PrefsDoc {
  routingRules?: { value: unknown; updatedAt: number }
  transcriptionGlossary?: { value: string; updatedAt: number }
  transcriptionPacks?: { value: string[]; updatedAt: number }
  pricingProfiles?: Record<string, PrefItem>
  quoteDrafts?: Record<string, PrefItem>
  /** id → deletion time. Keeps a delete from being undone by another machine
   *  that still holds the item. */
  deleted?: Record<string, number>
  updatedAt?: number
}

function prefsRef(uid: string) {
  return getDb().collection('userPrefs').doc(uid)
}

/** Merge one incoming collection into the stored one: newest write per id
 *  wins, and a tombstone newer than the item removes it. */
function mergePrefCollection(
  current: Record<string, PrefItem>,
  incoming: Array<{ id?: string; data?: unknown; updatedAt?: number }>,
  tombstones: Record<string, number>,
): Record<string, PrefItem> {
  const out: Record<string, PrefItem> = { ...current }
  for (const raw of incoming.slice(0, PREFS_MAX_ITEMS)) {
    const id = String(raw?.id || '').slice(0, 120)
    if (!id || raw?.data === undefined) continue
    if (JSON.stringify(raw.data).length > PREFS_MAX_ITEM_BYTES) continue
    const at = Number(raw.updatedAt) || Date.now()
    // A delete that happened AFTER this version of the item stands.
    if ((tombstones[id] || 0) > at) continue
    if (!out[id] || (out[id].updatedAt || 0) <= at) out[id] = { data: raw.data, updatedAt: at }
  }
  for (const id of Object.keys(tombstones)) {
    if (out[id] && (out[id].updatedAt || 0) <= tombstones[id]) delete out[id]
  }
  // Bound the stored set: drop the oldest beyond the cap.
  const ids = Object.keys(out)
  if (ids.length > PREFS_MAX_ITEMS) {
    ids
      .sort((a, b) => (out[a].updatedAt || 0) - (out[b].updatedAt || 0))
      .slice(0, ids.length - PREFS_MAX_ITEMS)
      .forEach((id) => delete out[id])
  }
  return out
}

/** Flatten the stored shape into what the app actually applies. */
function prefsView(d: PrefsDoc) {
  const list = (m?: Record<string, PrefItem>) =>
    Object.entries(m || {}).map(([id, v]) => ({ id, data: v.data, updatedAt: v.updatedAt }))
  return {
    routingRules: d.routingRules?.value ?? null,
    transcriptionGlossary: d.transcriptionGlossary?.value ?? null,
    transcriptionPacks: d.transcriptionPacks?.value ?? null,
    pricingProfiles: list(d.pricingProfiles),
    quoteDrafts: list(d.quoteDrafts),
    deleted: d.deleted || {},
    updatedAt: d.updatedAt || 0,
  }
}

/** action=prefs-pull → everything this account has synced. */
async function handlePrefsPull(req: VercelRequest, res: VercelResponse) {
  const who = await seatVerifyUser((req.body || {}) as Record<string, string>)
  if (!who) return res.status(401).json({ ok: false, error: 'unauthorized' })
  const snap = await prefsRef(who.uid).get()
  const doc = (snap.exists ? (snap.data() as PrefsDoc) : {}) || {}
  return res.status(200).json({ ok: true, prefs: prefsView(doc) })
}

/** action=prefs-push → apply a local change, then return the merged truth. */
async function handlePrefsPush(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as {
    idToken?: string
    sessionToken?: string
    routingRules?: unknown
    transcriptionGlossary?: string
    transcriptionPacks?: string[]
    pricingProfiles?: Array<{ id?: string; data?: unknown; updatedAt?: number }>
    quoteDrafts?: Array<{ id?: string; data?: unknown; updatedAt?: number }>
    deleted?: string[]
  }
  const who = await seatVerifyUser(body)
  if (!who) return res.status(401).json({ ok: false, error: 'unauthorized' })
  if (JSON.stringify(body).length > PREFS_MAX_BODY_BYTES) {
    return res.status(413).json({ ok: false, error: 'too_large' })
  }
  if (!tryRateLimit(`prefs-push_${who.uid}`, 120, 60 * 60)) {
    return res.status(429).json({ ok: false, error: 'rate_limited' })
  }

  const ref = prefsRef(who.uid)
  const now = Date.now()
  let view: ReturnType<typeof prefsView> | null = null
  await getDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const cur = ((snap.exists ? (snap.data() as PrefsDoc) : {}) || {}) as PrefsDoc
    const next: PrefsDoc = { ...cur }

    // Scalars: the sender only includes one when the USER just changed it, so
    // "latest push wins" is the whole rule — no client clock involved.
    if (body.routingRules !== undefined) {
      next.routingRules = { value: body.routingRules, updatedAt: now }
    }
    if (typeof body.transcriptionGlossary === 'string') {
      next.transcriptionGlossary = {
        value: body.transcriptionGlossary.slice(0, 20000),
        updatedAt: now,
      }
    }
    if (Array.isArray(body.transcriptionPacks)) {
      next.transcriptionPacks = {
        value: body.transcriptionPacks.slice(0, 100).map((p) => String(p).slice(0, 80)),
        updatedAt: now,
      }
    }

    const tombs: Record<string, number> = { ...(cur.deleted || {}) }
    for (const id of (body.deleted || []).slice(0, PREFS_MAX_ITEMS)) {
      const k = String(id || '').slice(0, 120)
      if (k) tombs[k] = now
    }
    next.deleted = tombs

    if (Array.isArray(body.pricingProfiles)) {
      next.pricingProfiles = mergePrefCollection(cur.pricingProfiles || {}, body.pricingProfiles, tombs)
    } else if (Object.keys(tombs).length) {
      next.pricingProfiles = mergePrefCollection(cur.pricingProfiles || {}, [], tombs)
    }
    if (Array.isArray(body.quoteDrafts)) {
      next.quoteDrafts = mergePrefCollection(cur.quoteDrafts || {}, body.quoteDrafts, tombs)
    } else if (Object.keys(tombs).length) {
      next.quoteDrafts = mergePrefCollection(cur.quoteDrafts || {}, [], tombs)
    }

    next.updatedAt = now
    tx.set(ref, next)
    view = prefsView(next)
  })
  return res.status(200).json({ ok: true, prefs: view })
}

/** action=device-list (user) → this account's computers, read-only.
 *  Deliberately does NOT claim: a browser has no hardware signature, and
 *  seats belong to desktop installs. */
async function handleDeviceList(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as { idToken?: string; sessionToken?: string }
  const who = await seatVerifyUser(body)
  if (!who) return res.status(401).json({ ok: false, error: 'unauthorized' })
  const snap = await getDb().collection('users').doc(who.uid).get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'no_user' })
  const user = snap.data() as Record<string, unknown>
  if (isSeatAdmin(who.email, user)) {
    return res.status(200).json({ ok: true, exempt: true, seats: null, devices: [] })
  }
  const tier = await resolveSeatTier(who.uid, who.email, user)
  const seats =
    TIER_DEVICE_SEATS[tier] + seatExtras(user)
  const devices = seatDevicesOf(user)
  return res.status(200).json({
    ok: true,
    seats,
    devices: seatDeviceView(devices, activeSeatIds(devices, seats)),
  })
}

/** Shape the device list for a client/admin view (newest activity first). */
function seatDeviceView(devices: SeatDeviceMap, activeIds: string[]) {
  return Object.entries(devices)
    .map(([id, d]) => ({
      deviceId: id,
      claimedAt: d.claimedAt || null,
      lastSeenAt: d.lastSeenAt || null,
      platform: d.platform || null,
      appVersion: d.appVersion || null,
      model: d.model || null,
      blocked: d.blocked === true,
      blockedAt: d.blockedAt || null,
      active: activeIds.includes(id),
    }))
    .sort((a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0))
}

/** action=device-claim (desktop, on every sign-in) → claim or refresh a seat.
 *  FAIL-CLOSED: anything unexpected refuses the seat rather than granting it. */
async function handleDeviceClaim(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as {
    idToken?: string
    sessionToken?: string
    deviceId?: string
    platform?: string
    appVersion?: string
    model?: string
  }
  const deviceId = String(body.deviceId || '').trim()
  if (!deviceId || deviceId.length < 16) {
    return res.status(400).json({ ok: false, error: 'device_missing' })
  }
  const who = await seatVerifyUser(body)
  if (!who) return res.status(401).json({ ok: false, error: 'unauthorized' })
  // A doc read plus a transaction per call, so cap the rate: a real user signs
  // in a handful of times a day, and this stops a patched client from grinding
  // the endpoint (and our Firestore quota) in a loop.
  if (!tryRateLimit(`device-claim_${who.uid}`, 60, 60 * 60)) {
    return res.status(429).json({ ok: false, error: 'rate_limited' })
  }

  const db = getDb()
  const ref = db.collection('users').doc(who.uid)
  const snap = await ref.get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'no_user' })
  const user = snap.data() as Record<string, unknown>

  // Admins are exempt from the seat cap entirely.
  if (isSeatAdmin(who.email, user)) {
    return res.status(200).json({ ok: true, exempt: true, seats: null, devices: [] })
  }

  // A blocked account, or another one on a blocked account's computer or mailbox.
  // `device_blocked` is what every version of the app already knows to show.
  if (user.blocked === true) {
    // Marked before a block closed the sign-in too: closed now, at the first contact.
    if (user.blockApplied !== true) await applyBlock(who.uid)
    return res.status(403).json({ ok: false, error: 'device_blocked' })
  }
  const ban = await banOf({ deviceId, email: who.email }, who.uid)
  if (ban) {
    if (user.bannedBy !== ban.uid) {
      await ref.update({ bannedBy: ban.uid })
      await sendTelegramAlert(
        `🚫 ${who.email} ניסה להיכנס מהמחשב או מהמייל של ${ban.email || ban.uid}, שחסום. הכניסה נדחתה.\nאם זה אדם אחר, ביטול החסימה של ${ban.email || ban.uid} יפתח גם לו.`,
      )
    }
    return res.status(403).json({ ok: false, error: 'device_blocked' })
  }

  const tier = await resolveSeatTier(who.uid, who.email, user)
  const extra = seatExtras(user)
  const seats = TIER_DEVICE_SEATS[tier] + extra
  const now = new Date().toISOString()

  // The seat decision runs in a TRANSACTION. Read-then-write outside one lets
  // two machines that start together both see the last seat free and both take
  // it, quietly putting the account over its limit — the exact thing this
  // feature exists to prevent. (The tier above is resolved outside the
  // transaction on purpose: it doesn't depend on the device map, and querying
  // productKeys inside would only widen the contention window.)
  let status = 500
  let payload: Record<string, unknown> = { ok: false, error: 'failed' }
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref)
    const u = (fresh.data() as Record<string, unknown>) || {}
    const devices = seatDevicesOf(u)
    const known = Object.prototype.hasOwnProperty.call(devices, deviceId)

    // Barred machine — refused outright, and NOT by falling through to the
    // capacity check: a block must hold even when seats are free.
    if (known && devices[deviceId]?.blocked) {
      status = 403
      payload = { ok: false, error: 'device_blocked' }
      return
    }

    if (!known && activeSeatIds(devices, seats).length >= seats) {
      // No room. Report the occupying machines so the app can name them.
      status = 409
      payload = {
        ok: false,
        error: 'device_limit',
        tier,
        seats,
        devices: seatDeviceView(devices, activeSeatIds(devices, seats)),
      }
      return
    }

    const entry: SeatDevice = {
      claimedAt: known ? devices[deviceId].claimedAt || now : now,
      lastSeenAt: now,
      platform: String(body.platform || '').slice(0, 40) || devices[deviceId]?.platform || '',
      appVersion: String(body.appVersion || '').slice(0, 20) || devices[deviceId]?.appVersion || '',
      model: String(body.model || '').slice(0, 120) || devices[deviceId]?.model || '',
    }
    const next: SeatDeviceMap = { ...devices, [deviceId]: entry }
    const activeIds = activeSeatIds(next, seats)
    // A machine that only just claimed can still be inactive if the allowance
    // already shrank below the number of held seats (a downgrade).
    if (!activeIds.includes(deviceId)) {
      status = 409
      payload = {
        ok: false,
        error: 'device_limit',
        tier,
        seats,
        devices: seatDeviceView(next, activeIds),
      }
      return
    }
    // Keep the legacy single `deviceId` pointing at the PRIMARY (earliest) seat
    // so older app versions, which still enforce that field, keep working.
    tx.set(
      ref,
      {
        devices: next,
        deviceId: activeIds[0] || deviceId,
        lastSignInAt: now,
        // The authoritative allowance, published so the desktop's "my
        // computers" card and the admin row can state it without re-deriving
        // it (and getting it subtly wrong for, say, a trial).
        deviceSeats: seats,
      },
      { merge: true },
    )
    status = 200
    payload = { ok: true, tier, seats, devices: seatDeviceView(next, activeIds) }
  })
  return res.status(status).json(payload)
}

/** action=device-release-request-code → email the account owner a 6-digit code.
 *  Releasing a seat must prove control of the MAILBOX, not just the session. */
async function handleDeviceReleaseRequestCode(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as { idToken?: string; sessionToken?: string }
  const who = await seatVerifyUser(body)
  if (!who || !who.email) return res.status(401).json({ ok: false, error: 'unauthorized' })
  if (!tryRateLimit(`device-release_${sanitizeEmailKey(who.email)}`, 5, 60 * 60)) {
    return res.status(429).json({ ok: false, error: 'יותר מדי בקשות. נסו שוב בעוד שעה.' })
  }
  const code = String(Math.floor(100000 + Math.random() * 900000))
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  await getDb()
    .collection('emailVerifications')
    .doc(`devrel_${sanitizeEmailKey(who.email)}`)
    .set({
      email: who.email,
      codeHash: hashCode(code, salt),
      expiresAt: Date.now() + 15 * 60 * 1000,
      attempts: 0,
      createdAt: Date.now(),
    })
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    return res.status(500).json({ ok: false, error: 'שירות שליחת המייל לא מוגדר.' })
  }
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: who.email,
    subject: `${code} — קוד לשחרור מחשב`,
    html: renderEmail({
      heading: 'שחרור מחשב מהחשבון',
      contentHtml: `
        <p style="font-size:14px;line-height:1.7;margin:0 0 14px;color:#C9BFA8;">
          ביקשת לשחרר מחשב מהחשבון שלך. הקוד לאישור:
        </p>
        <p style="font-size:30px;font-weight:700;letter-spacing:6px;margin:0 0 14px;color:#E8DCC0;" dir="ltr">${code}</p>
        <p style="font-size:12px;margin:0;color:#5C5444;">
          הקוד תקף ל-15 דקות. אם לא ביקשת זאת — אפשר להתעלם מהמייל, ולא בוצע שום שינוי.
        </p>`,
    }),
  })
  return res.status(200).json({ ok: true })
}

/** action=device-release-confirm → verify the code, then free the seat. */
async function handleDeviceReleaseConfirm(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as {
    idToken?: string
    sessionToken?: string
    code?: string
    deviceId?: string
  }
  const who = await seatVerifyUser(body)
  if (!who || !who.email) return res.status(401).json({ ok: false, error: 'unauthorized' })
  const target = String(body.deviceId || '').trim()
  const code = String(body.code || '').trim()
  if (!target || !code) return res.status(400).json({ ok: false, error: 'missing' })

  const db = getDb()
  const codeRef = db.collection('emailVerifications').doc(`devrel_${sanitizeEmailKey(who.email)}`)
  const codeSnap = await codeRef.get()
  if (!codeSnap.exists) return res.status(400).json({ ok: false, error: 'קוד לא נמצא. בקשו קוד חדש.' })
  const cd = codeSnap.data() as { codeHash?: string; expiresAt?: number; attempts?: number }
  if ((cd.attempts || 0) >= 5) {
    return res.status(429).json({ ok: false, error: 'יותר מדי ניסיונות. בקשו קוד חדש.' })
  }
  if (!cd.expiresAt || cd.expiresAt < Date.now()) {
    return res.status(410).json({ ok: false, error: 'הקוד פג תוקף. בקשו קוד חדש.' })
  }
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  if (cd.codeHash !== hashCode(code, salt)) {
    await codeRef.set({ attempts: (cd.attempts || 0) + 1 }, { merge: true })
    return res.status(400).json({ ok: false, error: 'קוד שגוי.' })
  }

  const ref = db.collection('users').doc(who.uid)
  const snap = await ref.get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'no_user' })
  const user = snap.data() as Record<string, unknown>
  const devices = seatDevicesOf(user)
  if (!Object.prototype.hasOwnProperty.call(devices, target)) {
    return res.status(404).json({ ok: false, error: 'המחשב לא נמצא בחשבון.' })
  }
  // A blocked machine may NOT be released by the user: releasing deletes the
  // entry, and the entry IS the ban — so this would let the owner of a barred
  // machine lift its block from any other computer. Only the admin can undo it.
  if (devices[target]?.blocked) {
    return res
      .status(403)
      .json({ ok: false, error: 'המחשב הזה נחסם על ידי מנהל המערכת.' })
  }
  delete devices[target]
  const tier = await resolveSeatTier(who.uid, who.email, user)
  const seats = TIER_DEVICE_SEATS[tier] + seatExtras(user)
  const activeIds = activeSeatIds(devices, seats)
  // MUST be an explicit field delete: `set(..., {merge:true})` MERGES nested
  // maps, so writing the trimmed map back would leave the removed machine in
  // place and the release would silently do nothing.
  await ref.update(
    new FieldPath('devices', target),
    FieldValue.delete(),
    'deviceId',
    activeIds[0] || null,
  )
  await codeRef.delete().catch(() => {})
  return res.status(200).json({ ok: true, devices: seatDeviceView(devices, activeIds) })
}

/** action=admin-device-list → devices + seat maths for one user. */
async function handleAdminDeviceList(req: VercelRequest, res: VercelResponse) {
  // A READ — gated by the 12h admin 2FA session, like admin-list-users. Only
  // the mutations below step up, so merely opening the panel doesn't demand a
  // passkey every time.
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const uid = String((req.body as { uid?: string })?.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  const snap = await getDb().collection('users').doc(uid).get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'not-found' })
  const user = snap.data() as Record<string, unknown>
  const email = String(user.email || '')
  const tier = await resolveSeatTier(uid, email, user)
  const extra = seatExtras(user)
  const seats = TIER_DEVICE_SEATS[tier] + extra
  const devices = seatDevicesOf(user)
  return res.status(200).json({
    ok: true,
    tier,
    seats,
    baseSeats: TIER_DEVICE_SEATS[tier],
    extraSeats: extra,
    exempt: isSeatAdmin(email, user),
    devices: seatDeviceView(devices, activeSeatIds(devices, seats)),
  })
}

/** action=admin-device-revoke → free one machine's seat. The desktop's live
 *  user-doc listener kicks that machine within seconds. */
async function handleAdminDeviceRevoke(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string; deviceId?: string }
  const uid = String(body.uid || '').trim()
  const target = String(body.deviceId || '').trim()
  if (!uid || !target) return res.status(400).json({ ok: false, error: 'missing' })
  const db = getDb()
  const ref = db.collection('users').doc(uid)
  const snap = await ref.get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'not-found' })
  const user = snap.data() as Record<string, unknown>
  const devices = seatDevicesOf(user)
  delete devices[target]
  const tier = await resolveSeatTier(uid, String(user.email || ''), user)
  const seats = TIER_DEVICE_SEATS[tier] + seatExtras(user)
  const activeIds = activeSeatIds(devices, seats)
  // Explicit field delete — see the note in the user-release handler.
  await ref.update(
    new FieldPath('devices', target),
    FieldValue.delete(),
    'deviceId',
    activeIds[0] || null,
  )
  return res.status(200).json({ ok: true, devices: seatDeviceView(devices, activeIds) })
}

/** action=admin-device-block / admin-device-unblock → bar a machine from this
 *  account (or lift the ban). Blocking frees the seat immediately AND stops
 *  that machine signing in again — unlike a plain revoke, after which it could
 *  simply take a free seat back. */
async function handleAdminDeviceBlock(
  req: VercelRequest,
  res: VercelResponse,
  blocked: boolean,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string; deviceId?: string }
  const uid = String(body.uid || '').trim()
  const target = String(body.deviceId || '').trim()
  if (!uid || !target) return res.status(400).json({ ok: false, error: 'missing' })
  const db = getDb()
  const ref = db.collection('users').doc(uid)
  const snap = await ref.get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'not-found' })
  const user = snap.data() as Record<string, unknown>
  const devices = seatDevicesOf(user)
  if (!Object.prototype.hasOwnProperty.call(devices, target)) {
    return res.status(404).json({ ok: false, error: 'המחשב לא נמצא בחשבון.' })
  }
  devices[target] = {
    ...devices[target],
    blocked,
    blockedAt: blocked ? new Date().toISOString() : '',
  }
  const tier = await resolveSeatTier(uid, String(user.email || ''), user)
  const seats = TIER_DEVICE_SEATS[tier] + seatExtras(user)
  const activeIds = activeSeatIds(devices, seats)
  // Write the whole map: we're mutating an entry, not removing a key, so the
  // merge semantics that break deletes are harmless here.
  await ref.set({ devices, deviceId: activeIds[0] || null }, { merge: true })
  return res.status(200).json({ ok: true, devices: seatDeviceView(devices, activeIds) })
}

/** action=admin-set-device-seats → grant/remove EXTRA seats (additive). */
async function handleAdminSetDeviceSeats(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { uid?: string; extraSeats?: number }
  const uid = String(body.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid' })
  const extra = Math.max(0, Math.min(20, Math.floor(Number(body.extraSeats) || 0)))
  await getDb().collection('users').doc(uid).set({ extraDeviceSeats: extra }, { merge: true })
  return res.status(200).json({ ok: true, extraSeats: extra })
}

async function handleDeviceCheckReport(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = (req.body || {}) as {
    code?: string
    deviceId?: string
    idToken?: string
  }
  const code = String(body.code || '').trim().toUpperCase()
  const deviceId = String(body.deviceId || '').trim()
  if (!code) return res.status(400).json({ ok: false, error: 'קוד חסר' })
  if (!deviceId || deviceId.length < 16) {
    return res
      .status(400)
      .json({ ok: false, error: 'לא ניתן לזהות את המחשב' })
  }

  const db = getDb()
  const ref = db.collection('deviceChecks').doc(code)
  const snap = await ref.get()
  if (!snap.exists) {
    return res.status(404).json({ ok: false, error: 'קוד לא תקין' })
  }
  const data = snap.data() as { expiresAt?: string } | undefined
  if (data?.expiresAt && new Date(data.expiresAt).getTime() < Date.now()) {
    return res.status(410).json({ ok: false, error: 'הקוד פג תוקף' })
  }

  // Optional logged-in context — which account is on this machine RIGHT
  // NOW (usually the confused "new" account). Best-effort; never required.
  let reportedByUid: string | null = null
  let reportedByEmail: string | null = null
  if (body.idToken) {
    try {
      const { getAuth } = await import('firebase-admin/auth')
      const dec = await getAuth(getFirebase()).verifyIdToken(String(body.idToken))
      reportedByUid = dec.uid
      reportedByEmail = (dec.email || '').toLowerCase() || null
    } catch {
      /* ignore — context only */
    }
  }

  // Resolve the device fingerprint → which account took a trial here.
  const san = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]/g, '_')
  const fpSnap = await db
    .collection('trialFingerprints')
    .doc(`device_${san(deviceId)}`)
    .get()
  let matched = false
  let matchedUid: string | null = null
  let matchedEmail: string | null = null
  let matchedName: string | null = null
  let matchedTrialAt: string | null = null
  if (fpSnap.exists) {
    const fp = fpSnap.data() as
      | { uid?: string; email?: string; requestedAt?: string }
      | undefined
    matched = true
    matchedUid = fp?.uid || null
    matchedEmail = fp?.email || null
    matchedTrialAt = fp?.requestedAt || null
    if (matchedUid) {
      try {
        const us = await db.collection('users').doc(matchedUid).get()
        const ud = us.data() as
          | { name?: string; email?: string }
          | undefined
        matchedName = ud?.name || null
        if (!matchedEmail) matchedEmail = ud?.email || null
      } catch {
        /* ignore */
      }
    }
  }

  await ref.update({
    status: 'reported',
    deviceId,
    reportedAt: new Date().toISOString(),
    reportedByUid,
    reportedByEmail,
    matched,
    matchedUid,
    matchedEmail,
    matchedName,
    matchedTrialAt,
  })

  return res.status(200).json({ ok: true })
}

/* ──────────────────────────────────────────────────────────────
 *  Admin → Keys tab. Mirrors the desktop createKeys / deleteKey /
 *  setKeyExpiry helpers, server-side via the Admin SDK.
 * ────────────────────────────────────────────────────────────── */

async function handleAdminListKeys(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb().collection('productKeys').get()
  const keys = snap.docs.map((d) => ({
    ...(d.data() as Record<string, unknown>),
    id: d.id,
  }))
  return res.status(200).json({ ok: true, keys })
}

// ── Active subscriptions (admin "עסקאות וקבלות" tab) ──────────────────
// Lists every productKey with a live PayPal subscription + the account
// it's linked to, so the admin can stop auto-renewal for a user who was
// charged but didn't receive what they paid for.
async function handleAdminListSubscriptions(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb()
    .collection('productKeys')
    .where('subscriptionStatus', '==', 'active')
    .get()
  const subs = snap.docs
    .map((d) => {
      const k = d.data() as KeyDoc & { subscriptionCancelReason?: string }
      return {
        id: d.id,
        key: k.key || '',
        subscriptionId: k.subscriptionId || '',
        subscriptionStatus: k.subscriptionStatus || '',
        subscriptionPrice: k.subscriptionPrice ?? null,
        subscriptionCurrency: k.subscriptionCurrency ?? null,
        subscriptionPlanDays: k.subscriptionPlanDays ?? k.planDays ?? null,
        subscriptionStartedAt: k.subscriptionStartedAt ?? null,
        expiresAt: k.expiresAt ?? null,
        redeemedBy: k.redeemedBy ?? null,
        redeemedByEmail: k.redeemedByEmail ?? null,
        buyerEmail: k.buyerEmail ?? null,
        paymentFailedAt: k.paymentFailedAt ?? null,
      }
    })
    .filter((s) => s.subscriptionId)
  // Most recently started first.
  subs.sort((a, b) =>
    String(b.subscriptionStartedAt || '').localeCompare(
      String(a.subscriptionStartedAt || ''),
    ),
  )
  return res.status(200).json({ ok: true, subscriptions: subs })
}

// Admin-initiated cancellation: stops PayPal auto-renewal. The user keeps
// access until the current period's expiresAt (no future charges), matching
// the self-service /account cancel. Step-up gated (it touches billing).
async function handleAdminCancelSubscription(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { subscriptionId?: string; reason?: string }
  const subscriptionId = String(body.subscriptionId || '').trim()
  if (!subscriptionId) {
    return res.status(400).json({ ok: false, error: 'subscriptionId required' })
  }
  const reason =
    (body.reason || '').slice(0, MAX_REASON_LENGTH).trim() ||
    `Cancelled by admin (${admin}) via panel`

  const db = getDb()
  const snap = await db
    .collection('productKeys')
    .where('subscriptionId', '==', subscriptionId)
    .limit(1)
    .get()
  if (snap.empty) {
    return res.status(404).json({ ok: false, error: 'מנוי לא נמצא' })
  }
  const keyDoc = snap.docs[0]
  const key = keyDoc.data() as KeyDoc
  if (
    key.subscriptionStatus === 'cancelled' ||
    key.subscriptionStatus === 'expired'
  ) {
    return res.status(200).json({ ok: true, alreadyCancelled: true })
  }

  if (!(await cancelScheduledChange(key as Parameters<typeof cancelScheduledChange>[0], keyDoc.ref, reason))) {
    return res.status(502).json({ ok: false, error: STILL_BILLING })
  }
  try {
    await paypalCall(
      'POST',
      `/v1/billing/subscriptions/${subscriptionId}/cancel`,
      { reason },
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : 'שגיאה לא ידועה'
    // Already-cancelled on PayPal's side → reconcile our record and succeed.
    if (message.includes('SUBSCRIPTION_STATUS_INVALID')) {
      await keyDoc.ref.update({
        subscriptionStatus: 'cancelled',
        subscriptionCancelledAt: new Date().toISOString(),
        subscriptionCancelReason: reason,
      })
      return res.status(200).json({ ok: true, alreadyCancelled: true })
    }
    return res
      .status(502)
      .json({ ok: false, error: `הביטול אצל חברת הסליקה נכשל: ${message}` })
  }

  await keyDoc.ref.update({
    subscriptionStatus: 'cancelled',
    subscriptionCancelledAt: new Date().toISOString(),
    subscriptionCancelReason: reason,
  })
  // Confirm to the customer that their subscription really was stopped.
  const recipient = key.buyerEmail || key.redeemedByEmail
  if (recipient) {
    void sendCancellationEmail({
      to: recipient,
      validUntil: key.expiresAt ? new Date(key.expiresAt) : null,
      reason,
      cancelledFrom: 'admin',
      tier: key.tier,
    }).catch((err) =>
      console.error('[admin-cancel-subscription] email failed:', err),
    )
  }
  return res.status(200).json({ ok: true, alreadyCancelled: false })
}

// ── Admin refund ─────────────────────────────────────────────────────
// Refunds the most recent completed charge on a subscription (full by
// default, or a specified partial amount). Uses PayPal's subscription
// transactions endpoint to find the capture id, then refunds it.
async function handleAdminRefundSubscription(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as {
    subscriptionId?: string
    amount?: number | string
    note?: string
  }
  const subscriptionId = String(body.subscriptionId || '').trim()
  if (!subscriptionId) {
    return res.status(400).json({ ok: false, error: 'subscriptionId required' })
  }

  // Find the latest COMPLETED transaction to refund.
  const end = new Date()
  const start = new Date(end.getTime() - 730 * 24 * 60 * 60 * 1000)
  let latest: {
    id: string
    status: string
    value: string
    currency: string
    time: string
  } | null = null
  try {
    const payload = await paypalCall<PaypalTransactionPayload>(
      'GET',
      `/v1/billing/subscriptions/${encodeURIComponent(
        subscriptionId,
      )}/transactions?start_time=${encodeURIComponent(
        start.toISOString(),
      )}&end_time=${encodeURIComponent(end.toISOString())}`,
    )
    for (const t of payload.transactions ?? []) {
      // A refunded charge stays "the last charge": pressing refund again must
      // never move on to the month before it.
      const status = (t.status || '').toUpperCase()
      if (!['COMPLETED', 'REFUNDED', 'PARTIALLY_REFUNDED'].includes(status)) continue
      const g = t.amount_with_breakdown?.gross_amount
      if (!t.id || !g?.value || !(Number(g.value) > 0)) continue
      if (!latest || String(t.time || '') > latest.time) {
        latest = {
          id: t.id,
          status,
          value: g.value,
          currency: g.currency_code || 'ILS',
          time: String(t.time || ''),
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'שגיאה'
    return res
      .status(502)
      .json({ ok: false, error: `שליפת העסקאות מחברת הסליקה נכשלה: ${message}` })
  }
  if (!latest) {
    return res
      .status(404)
      .json({ ok: false, error: 'לא נמצאה עסקה שניתן להחזיר עליה כסף' })
  }

  if (latest.status !== 'COMPLETED') {
    return res.status(409).json({
      ok: false,
      error: `על החיוב האחרון כבר בוצע החזר. אם צריך להחזיר סכום נוסף, זה נעשה באתר של ${isPaymeSale(latest.id) ? 'פיימי' : 'פייפאל'}, וההכנסות יתעדכנו לבד.`,
    })
  }

  // Optional partial amount; default = full refund of the last charge.
  const reqAmount =
    typeof body.amount === 'number'
      ? body.amount
      : body.amount != null && String(body.amount).trim() !== ''
        ? Number(body.amount)
        : NaN
  if (Number.isFinite(reqAmount) && reqAmount > 0) {
    if (reqAmount > Number(latest.value) + 0.001) {
      return res.status(400).json({
        ok: false,
        error: `הסכום גדול מהחיוב האחרון (${latest.value} ${latest.currency})`,
      })
    }
  }
  const adminRefundAmount =
    Number.isFinite(reqAmount) && reqAmount > 0 ? reqAmount : Number(latest.value)

  let adminRefundId = ''
  try {
    // A double click is one refund: the request id is the charge + amount.
    adminRefundId = (
      await refundSubscriptionCharge(
        latest.id,
        adminRefundAmount,
        latest.currency,
        body.note || 'Refund issued by support',
      )
    ).id
  } catch (err) {
    const message = err instanceof Error ? err.message : 'שגיאה'
    return res
      .status(502)
      .json({ ok: false, error: `ההחזר אצל חברת הסליקה נכשל: ${message}` })
  }
  let stopped = true

  // A refund always also STOPS the subscription — no point refunding a
  // charge and then letting it bill again. Best-effort: the refund
  // already succeeded, so a cancel hiccup must not fail the request.
  try {
    const db = getDb()
    const snap = await db
      .collection('productKeys')
      .where('subscriptionId', '==', subscriptionId)
      .limit(1)
      .get()
    if (!snap.empty) {
      const keyDoc = snap.docs[0]
      const key = keyDoc.data() as KeyDoc
      // The refund leaves revenue, VAT and commission (same as a customer
      // cancellation refund).
      await recordCasualRefund({
        subscriptionId,
        key: key as Parameters<typeof recordCasualRefund>[0]['key'],
        amount: adminRefundAmount,
        refundId: adminRefundId,
        saleId: latest.id,
      })
      if (
        key.subscriptionStatus !== 'cancelled' &&
        key.subscriptionStatus !== 'expired'
      ) {
        stopped = !(await stopBillingOf([keyDoc], `Refunded by admin (${admin})`)).length
        if (!stopped) {
          await sendTelegramAlert(
            `🚨 ההחזר בוצע אבל חברת הסליקה לא עצרה את המנוי, והלקוח יחויב שוב.\nמנוי: ${subscriptionId}\nצריך לעצור אותו מפאנל הניהול או באתר של פייפאל.`,
          )
        }
        const recipient = key.buyerEmail || key.redeemedByEmail
        if (recipient && stopped) {
          void sendCancellationEmail({
            to: recipient,
            validUntil: key.expiresAt ? new Date(key.expiresAt) : null,
            reason: 'Refund issued by support',
            cancelledFrom: 'admin',
            tier: key.tier,
          }).catch((e) =>
            console.error('[admin-refund] email failed:', e),
          )
        }
      }
    }
  } catch (e) {
    console.warn('[admin-refund] reconcile warn:', e)
  }

  const refundedValue =
    Number.isFinite(reqAmount) && reqAmount > 0
      ? reqAmount.toFixed(2)
      : latest.value
  return res.status(200).json({
    ok: true,
    cancelled: stopped,
    refunded: { value: refundedValue, currency: latest.currency },
  })
}

// ── Admin link subscription → account ────────────────────────────────
// Re-binds a subscription's product key to a chosen account so the user
// gets (and keeps) Pro — including on future renewals — even if the
// original redemption never happened / went to the wrong account.
async function handleAdminLinkSubscription(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { subscriptionId?: string; email?: string }
  const subscriptionId = String(body.subscriptionId || '').trim()
  const email = String(body.email || '').trim().toLowerCase()
  if (!subscriptionId || !email) {
    return res
      .status(400)
      .json({ ok: false, error: 'subscriptionId + email required' })
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל לא תקינה' })
  }

  // Resolve the target account.
  let targetUid: string
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const rec = await getAuth(getFirebase()).getUserByEmail(email)
    targetUid = rec.uid
  } catch (err) {
    if ((err as { code?: string }).code === 'auth/user-not-found') {
      return res
        .status(404)
        .json({ ok: false, error: 'משתמש עם המייל הזה לא קיים' })
    }
    console.error('[admin-link-subscription] getUserByEmail failed:', err)
    return res.status(500).json({ ok: false, error: 'lookup failed' })
  }

  const db = getDb()
  const snap = await db
    .collection('productKeys')
    .where('subscriptionId', '==', subscriptionId)
    .limit(1)
    .get()
  if (snap.empty) {
    return res.status(404).json({ ok: false, error: 'מנוי לא נמצא' })
  }
  const keyDoc = snap.docs[0]

  // Account-lock: unlink any OTHER keys currently bound to this account so
  // the linked subscription becomes their single active key (mirrors
  // /api/keys/redeem + admin-grant-pro).
  const priorSnap = await db
    .collection('productKeys')
    .where('redeemedBy', '==', targetUid)
    .get()
  if (priorSnap.docs.some((d) => d.id !== keyDoc.id && billingSubsOf(d.data() as KeyDoc).length)) {
    return res.status(409).json({ ok: false, error: PAYING_ACCOUNT })
  }
  const replacedAt = new Date().toISOString()
  for (const d of priorSnap.docs) {
    if (d.id === keyDoc.id) continue
    await d.ref
      .update({ redeemedBy: null, redeemedByEmail: null, replacedAt })
      .catch(() => undefined)
  }

  const cur = keyDoc.data() as KeyDoc & { redeemedAt?: string }
  await keyDoc.ref.update({
    redeemedBy: targetUid,
    redeemedByEmail: email,
    buyerEmail: cur.buyerEmail || email,
    redeemedAt: cur.redeemedAt || new Date().toISOString(),
    linkedByAdmin: admin,
    linkedAt: new Date().toISOString(),
  })
  return res.status(200).json({ ok: true, uid: targetUid })
}

async function handleAdminCreateKey(req: VercelRequest, res: VercelResponse) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as { expiresAt?: string | null; tier?: string }
  // Which tier the key grants (Basic / Pro / Ultra); default 'pro'. 'free'
  // isn't a purchasable key.
  const keyTier = (['basic', 'pro', 'ultra'] as const).includes(
    String(body.tier) as 'basic' | 'pro' | 'ultra',
  )
    ? (String(body.tier) as 'basic' | 'pro' | 'ultra')
    : 'pro'
  // Validate expiry: null (perpetual) or a future ISO string.
  let expiresAt: string | null = null
  if (body.expiresAt) {
    const ms = new Date(body.expiresAt).getTime()
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      return res.status(400).json({ ok: false, error: 'תוקף לא תקין' })
    }
    expiresAt = new Date(body.expiresAt).toISOString()
  }
  const db = getDb()
  // Retry on the astronomically-unlikely collision.
  let keyString = generateKeyString()
  for (let i = 0; i < 5; i++) {
    const exists = await db.collection('productKeys').doc(keyString).get()
    if (!exists.exists) break
    keyString = generateKeyString()
  }
  const data = {
    key: keyString,
    tier: keyTier,
    redeemedBy: null,
    redeemedByEmail: null,
    redeemedAt: null,
    expiresAt,
    createdAt: new Date().toISOString(),
    createdBy: `admin-web:${admin}`,
  }
  await db.collection('productKeys').doc(keyString).set(data)
  return res.status(200).json({ ok: true, key: { ...data, id: keyString } })
}

async function handleAdminDeleteKey(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { keyId?: string }
  const keyId = String(body.keyId || '').trim()
  if (!keyId) return res.status(400).json({ ok: false, error: 'keyId' })
  const ref = getDb().collection('productKeys').doc(keyId)
  if ((await stopBillingOf([await ref.get()], 'Key deleted by admin')).length) {
    return res.status(502).json({ ok: false, error: STILL_BILLING })
  }
  await ref.delete()
  return res.status(200).json({ ok: true })
}

async function handleAdminSetKeyExpiry(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { keyId?: string; expiresAt?: string | null }
  const keyId = String(body.keyId || '').trim()
  if (!keyId) return res.status(400).json({ ok: false, error: 'keyId' })
  let expiresAt: string | null = null
  if (body.expiresAt) {
    const ms = new Date(body.expiresAt).getTime()
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      return res.status(400).json({ ok: false, error: 'תאריך לא תקין' })
    }
    expiresAt = new Date(body.expiresAt).toISOString()
  }
  await getDb().collection('productKeys').doc(keyId).update({ expiresAt })
  return res.status(200).json({ ok: true })
}

/* ──────────────────────────────────────────────────────────────
 *  Admin → Data tab. Per-user feature-usage analytics.
 * ────────────────────────────────────────────────────────────── */

async function handleAdminListUsageStats(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb()
    .collection('usageStats')
    .orderBy('date', 'desc')
    .limit(2000)
    .get()
  const stats = snap.docs.map((d) => d.data() as Record<string, unknown>)
  return res.status(200).json({ ok: true, stats })
}

/** Broadcast a "flush your local usage now" command to online
 *  clients (they listen on appConfig/usagePullCommand). */
async function handleAdminIssueUsagePull(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  await getDb()
    .collection('appConfig')
    .doc('usagePullCommand')
    .set({ issuedAt: new Date().toISOString(), issuedBy: admin })
  return res.status(200).json({ ok: true })
}

/* ──────────────────────────────────────────────────────────────
 *  Admin → Feedback tab. (Screenshot images are served separately by
 *  /api/feedback?fileId=… which proxies Telegram.)
 * ────────────────────────────────────────────────────────────── */

/* ──────────────────────────────────────────────────────────────
 *  Admin → Settings. App config (beta/plan mode) + terms/privacy.
 *  (Pricing edits stay desktop-only — they touch PayPal plan sync.)
 * ────────────────────────────────────────────────────────────── */

/**
 * The only yt-dlp flags the server will ever hand a desktop client, mirroring
 * the allowlist the client enforces again on arrival. Anything else — `--exec`
 * above all — would make this config document a way to run commands on every
 * machine running the app, so a list containing one bad entry is rejected
 * whole rather than filtered down to its acceptable parts.
 */
const PUSHABLE_EXTRACTOR_FLAGS = new Set([
  '--extractor-args',
  '--impersonate',
  '--user-agent',
])
function sanitizeExtractorArgs(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (value.length === 0) return []
  if (value.length > 8 || value.length % 2 !== 0) return null
  const out: string[] = []
  for (let i = 0; i < value.length; i += 2) {
    const flag = value[i]
    const val = value[i + 1]
    if (typeof flag !== 'string' || typeof val !== 'string') return null
    if (!PUSHABLE_EXTRACTOR_FLAGS.has(flag)) return null
    if (!val || val.length > 200 || val.startsWith('-')) return null
    out.push(flag, val)
  }
  return out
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

/** Is this a real release with a signed checksum list? (The desktop checks the
 *  signature itself; this only stops a typo from being approved.) */
async function isYtdlpRelease(version: string): Promise<boolean> {
  if (!/^\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d{1,6})?$/.test(version)) return false
  try {
    const r = await fetch(
      `https://github.com/yt-dlp/yt-dlp/releases/download/${version}/SHA2-512SUMS.sig`,
      { method: 'HEAD', signal: AbortSignal.timeout(6000) },
    )
    return r.ok
  } catch {
    return false
  }
}

async function handleAdminYtdlpLatest(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  return res.status(200).json({ ok: true, latest: await latestYtdlpVersion() })
}

// ── Offers in the desktop app (appConfig/global `promo`) ─────────────
const PROMO_TABS = ['sync', 'music-editor', 'revisions', 'deliveries', 'timetrack']
function cleanSay(v: unknown): { title: string; text: string } | null {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const title = typeof o.title === 'string' ? o.title.trim() : ''
  const text = typeof o.text === 'string' ? o.text.trim() : ''
  return title && text && title.length <= 60 && text.length <= 160 ? { title, text } : null
}
/** Only known fields, in range; null when something is wrong. */
function cleanPromo(raw: unknown): Record<string, unknown> | null {
  const obj = (v: unknown) => (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const when = (o: Record<string, unknown>) => {
    const every = Number(o.every)
    const after = Number(o.after)
    if (!(every >= 1 && every <= 365) || !(after >= 0 && after <= 600)) return null
    if (o.unit !== 'hours' && o.unit !== 'days') return null
    return { on: o.on === true, every: Math.round(every), unit: o.unit, after: Math.round(after) }
  }
  const big = obj(obj(raw).big)
  const tab = obj(obj(raw).tab)
  const bigWhen = when(big)
  const bigSay = cleanSay(big)
  const tabWhen = when(tab)
  if (!bigWhen || !bigSay || !tabWhen) return null
  const tools: Record<string, unknown> = {}
  for (const id of PROMO_TABS) {
    const t = obj(obj(tab.tools)[id])
    const say = cleanSay(t)
    if (!say) return null
    tools[id] = { on: t.on === true, ...say }
  }
  return { big: { ...bigWhen, ...bigSay }, tab: { ...tabWhen, basicToo: tab.basicToo === true, tools } }
}

async function handleAdminGetAppConfig(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb().collection('appConfig').doc('global').get()
  const d = (snap.exists ? snap.data() : {}) as {
    betaMode?: boolean
    planMode?: string
    logsPassword?: string
    proStorageGb?: number
    trialStorageGb?: number
    killSwitch?: boolean
    autoKill?: boolean
    dailyReadCeiling?: number
    dailyWriteCeiling?: number
    backupIntervalDays?: number
    backupIntervalMinutes?: number
    backupNotify?: boolean
    syncTelemetryDisabled?: boolean
    clientLogsDisabled?: boolean
    freeTranscriptionWeeklySec?: number
    ytExtractorArgs?: unknown
    ytdlpApproved?: unknown
  }
  // Sensitive fields (logs password + storage quotas) now live in the
  // admin-only adminConfig/global (clients can't read it). Prefer those;
  // fall back to the legacy appConfig copy during the transition.
  const adminSnap = await getDb().collection('adminConfig').doc('global').get()
  const ad = (adminSnap.exists ? adminSnap.data() : {}) as {
    logsPassword?: string
    proStorageGb?: number
    trialStorageGb?: number
  }
  if (typeof ad.logsPassword === 'string') d.logsPassword = ad.logsPassword
  if (typeof ad.proStorageGb === 'number') d.proStorageGb = ad.proStorageGb
  if (typeof ad.trialStorageGb === 'number') d.trialStorageGb = ad.trialStorageGb
  // Canonical backup cadence is now in MINUTES (lets the schedule go
  // below a day for testing / multiple-per-day). Older configs only
  // stored days — migrate on read so nothing breaks.
  const backupIntervalMinutes =
    typeof d.backupIntervalMinutes === 'number' && d.backupIntervalMinutes >= 1
      ? Math.round(d.backupIntervalMinutes)
      : typeof d.backupIntervalDays === 'number' && d.backupIntervalDays >= 1
        ? Math.round(d.backupIntervalDays) * 1440
        : 1440
  return res.status(200).json({
    ok: true,
    betaMode: d.betaMode === true,
    planMode: d.planMode === 'subscription' ? 'subscription' : 'hybrid',
    logsPassword: typeof d.logsPassword === 'string' ? d.logsPassword : '',
    // Storage quotas (GB). Defaults mirror the constants in
    // revisions.ts so the UI shows the real value before any override.
    proStorageGb:
      typeof d.proStorageGb === 'number' && d.proStorageGb > 0
        ? d.proStorageGb
        : 100,
    trialStorageGb:
      typeof d.trialStorageGb === 'number' && d.trialStorageGb > 0
        ? d.trialStorageGb
        : 1.5,
    // Cost protection / kill switch. 0 = off (no ceiling).
    killSwitch: d.killSwitch === true,
    autoKill: d.autoKill === true,
    dailyReadCeiling:
      typeof d.dailyReadCeiling === 'number' && d.dailyReadCeiling > 0
        ? d.dailyReadCeiling
        : 0,
    dailyWriteCeiling:
      typeof d.dailyWriteCeiling === 'number' && d.dailyWriteCeiling > 0
        ? d.dailyWriteCeiling
        : 0,
    // Backups: how often the daily cron actually creates a snapshot
    // (1 = every day) and whether to ping Telegram when it does.
    backupIntervalDays:
      typeof d.backupIntervalDays === 'number' && d.backupIntervalDays >= 1
        ? d.backupIntervalDays
        : 1,
    backupIntervalMinutes,
    backupNotify: d.backupNotify === true,
    syncTelemetryDisabled: d.syncTelemetryDisabled === true,
    clientLogsDisabled: d.clientLogsDisabled === true,
    // Free-tier weekly transcription quota, in seconds (default 5 min).
    freeTranscriptionWeeklySec:
      typeof d.freeTranscriptionWeeklySec === 'number' &&
      d.freeTranscriptionWeeklySec >= 0
        ? Math.floor(d.freeTranscriptionWeeklySec)
        : 300,
    // Emergency valve for YouTube extraction (desktop 1.9.513+). Empty is the
    // normal, healthy state: yt-dlp's own defaults.
    ytExtractorArgs: sanitizeExtractorArgs(d.ytExtractorArgs) ?? [],
    // The yt-dlp version computers with an older copy should fetch (desktop
    // 1.9.561+). '' = each app uses the copy it was packed with.
    ytdlpApproved: typeof d.ytdlpApproved === 'string' ? d.ytdlpApproved : '',
    // Offers in the app for whoever has no plan (desktop 1.9.600+); null = never set.
    promo: cleanPromo((d as { promo?: unknown }).promo),
  })
}

async function handleAdminSetAppConfig(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as {
    betaMode?: boolean
    planMode?: string
    logsPassword?: string
    proStorageGb?: number
    trialStorageGb?: number
    killSwitch?: boolean
    autoKill?: boolean
    dailyReadCeiling?: number
    dailyWriteCeiling?: number
    backupIntervalDays?: number
    backupIntervalMinutes?: number
    backupNotify?: boolean
    syncTelemetryDisabled?: boolean
    clientLogsDisabled?: boolean
    freeTranscriptionWeeklySec?: number
    ytExtractorArgs?: unknown
    ytdlpApproved?: unknown
    rtdbMonthlyCapMb?: number
    rtdbAutoBlock?: boolean
    rtdbBlocked?: boolean
    promo?: unknown
    promoShow?: unknown
  }
  const patch: Record<string, unknown> = {}
  // Sensitive fields go to the admin-only adminConfig/global, NOT the
  // client-readable appConfig/global.
  const adminPatch: Record<string, unknown> = {}
  if (typeof body.betaMode === 'boolean') patch.betaMode = body.betaMode
  // Global pause for audio-sync telemetry ingestion — when true the
  // presign endpoint refuses, so users upload NOTHING new.
  if (typeof body.syncTelemetryDisabled === 'boolean') {
    patch.syncTelemetryDisabled = body.syncTelemetryDisabled
  }
  if (typeof body.clientLogsDisabled === 'boolean') {
    patch.clientLogsDisabled = body.clientLogsDisabled
  }
  // Free-tier weekly transcription quota (seconds). 0 … 24h. Client-readable
  // (appConfig/global) — the desktop quota endpoint reads it.
  if (body.freeTranscriptionWeeklySec !== undefined) {
    const s = Number(body.freeTranscriptionWeeklySec)
    if (!Number.isFinite(s) || s < 0 || s > 86400) {
      return res
        .status(400)
        .json({ ok: false, error: 'מכסת תמלול לא תקינה (0–86400 שניות)' })
    }
    patch.freeTranscriptionWeeklySec = Math.floor(s)
  }
  if (body.planMode === 'hybrid' || body.planMode === 'subscription') {
    patch.planMode = body.planMode
  }
  // Extra yt-dlp extractor args pushed to every desktop client. Validated HERE
  // as well as on the client, so a bad value never reaches a machine: the app
  // would otherwise be asked to run flags it should never run.
  if (body.ytExtractorArgs !== undefined) {
    const clean = sanitizeExtractorArgs(body.ytExtractorArgs)
    if (!clean) {
      return res.status(400).json({
        ok: false,
        error:
          'הגדרת חילוץ לא תקינה. מותר רק --extractor-args / --impersonate / --user-agent, כל דגל עם ערך אחריו.',
      })
    }
    patch.ytExtractorArgs = clean
  }
  // Only a version number is ever pushed. The desktop fetches that release
  // from yt-dlp itself and checks its signature before anything runs.
  if (body.ytdlpApproved !== undefined) {
    const v = String(body.ytdlpApproved || '').trim()
    if (v && !(await isYtdlpRelease(v))) {
      return res
        .status(400)
        .json({ ok: false, error: 'לא נמצאה גירסה רשמית כזאת של רכיב ההורדה' })
    }
    patch.ytdlpApproved = v
  }
  if (body.promo !== undefined) {
    const promo = cleanPromo(body.promo)
    if (!promo) {
      return res.status(400).json({
        ok: false,
        error: 'הגדרת הפרסומות לא תקינה. צריך תדירות בין 1 ל־365, המתנה עד 600 דקות, וכותרת וטקסט לכל פרסומת.',
      })
    }
    patch.promo = promo
  }
  // "Show it on mine now": every open app hears of it, only an admin's account shows it,
  // and only for two minutes. The time is the server's.
  if (body.promoShow !== undefined) {
    const s = (body.promoShow || {}) as Record<string, unknown>
    const say = cleanSay(s)
    const kind = s.kind === 'big' || s.kind === 'tab' ? s.kind : null
    if (!say || !kind || !PROMO_TABS.includes(String(s.tab))) {
      return res.status(400).json({ ok: false, error: 'חסרים כותרת או טקסט לפרסומת' })
    }
    patch.promoShow = { kind, tab: String(s.tab), ...say, at: Date.now() }
  }
  // Logs/DevTools password for the desktop Ctrl+Shift+1 shortcut —
  // admin-only (verified server-side via verify-logs-password).
  if (typeof body.logsPassword === 'string') {
    adminPatch.logsPassword = body.logsPassword.trim()
  }
  // Per-tier R2 storage quotas in GB (fractional allowed, e.g. 1.5).
  // Bounded to a sane range so a typo can't hand out petabytes.
  const validGb = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 100000
  if (body.proStorageGb !== undefined) {
    if (!validGb(body.proStorageGb)) {
      return res
        .status(400)
        .json({ ok: false, error: 'proStorageGb לא תקין (0–100000)' })
    }
    adminPatch.proStorageGb = body.proStorageGb
  }
  if (body.trialStorageGb !== undefined) {
    if (!validGb(body.trialStorageGb)) {
      return res
        .status(400)
        .json({ ok: false, error: 'trialStorageGb לא תקין (0–100000)' })
    }
    adminPatch.trialStorageGb = body.trialStorageGb
  }
  // ── Cost protection / kill switch ──────────────────────────────
  if (typeof body.killSwitch === 'boolean') patch.killSwitch = body.killSwitch
  if (typeof body.autoKill === 'boolean') patch.autoKill = body.autoKill
  // Ceilings: 0 (or any non-positive) means "off". Bound to a sane max
  // so a typo can't set an absurd value. Daily read/write counts.
  const validCeiling = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000_000
  if (body.dailyReadCeiling !== undefined) {
    if (!validCeiling(body.dailyReadCeiling)) {
      return res
        .status(400)
        .json({ ok: false, error: 'תקרת קריאות לא תקינה' })
    }
    patch.dailyReadCeiling = Math.round(body.dailyReadCeiling)
  }
  if (body.dailyWriteCeiling !== undefined) {
    if (!validCeiling(body.dailyWriteCeiling)) {
      return res
        .status(400)
        .json({ ok: false, error: 'תקרת כתיבות לא תקינה' })
    }
    patch.dailyWriteCeiling = Math.round(body.dailyWriteCeiling)
  }
  // ── Backups ────────────────────────────────────────────────────
  // Canonical unit is MINUTES (1 minute … 365 days). We keep
  // backupIntervalDays in sync for any legacy reader, but the cron +
  // the in-panel scheduler both read minutes.
  if (body.backupIntervalMinutes !== undefined) {
    const m = Number(body.backupIntervalMinutes)
    if (!Number.isFinite(m) || m < 1 || m > 365 * 1440) {
      return res
        .status(400)
        .json({ ok: false, error: 'תדירות גיבוי לא תקינה' })
    }
    patch.backupIntervalMinutes = Math.round(m)
    patch.backupIntervalDays = Math.max(1, Math.round(m / 1440))
  } else if (body.backupIntervalDays !== undefined) {
    const n = Number(body.backupIntervalDays)
    if (!Number.isFinite(n) || n < 1 || n > 365) {
      return res
        .status(400)
        .json({ ok: false, error: 'תדירות גיבוי לא תקינה (1–365 ימים)' })
    }
    patch.backupIntervalDays = Math.round(n)
    patch.backupIntervalMinutes = Math.round(n) * 1440
  }
  if (typeof body.backupNotify === 'boolean') {
    patch.backupNotify = body.backupNotify
  }
  // ── Realtime Database (presence) cost guard ────────────────────
  // Cap in MB downloaded per month; 0 = no cap. rtdbBlocked flips the
  // database rules RIGHT HERE (deny-all ↔ presence rules) before the flag
  // is saved, so the flag never claims a state the database isn't in.
  if (body.rtdbMonthlyCapMb !== undefined) {
    const mb = Number(body.rtdbMonthlyCapMb)
    if (!Number.isFinite(mb) || mb < 0 || mb > 10_000_000) {
      return res.status(400).json({ ok: false, error: 'תקרת הורדה לא תקינה' })
    }
    patch.rtdbMonthlyCapMb = Math.round(mb)
  }
  if (typeof body.rtdbAutoBlock === 'boolean') patch.rtdbAutoBlock = body.rtdbAutoBlock
  if (typeof body.rtdbBlocked === 'boolean') {
    await setRtdbLocked(body.rtdbBlocked)
    patch.rtdbBlocked = body.rtdbBlocked
    patch.rtdbBlockedAt = body.rtdbBlocked ? new Date().toISOString() : null
    patch.rtdbBlockedReason = body.rtdbBlocked ? 'נחסם ידנית מהפאנל' : null
  }
  if (Object.keys(patch).length === 0 && Object.keys(adminPatch).length === 0) {
    return res.status(400).json({ ok: false, error: 'no fields' })
  }
  if (Object.keys(patch).length > 0) {
    await getDb()
      .collection('appConfig')
      .doc('global')
      .set(patch, { merge: true })
  }
  // Sensitive fields → admin-only doc, and DELETE any legacy copies left
  // in the client-readable appConfig/global so they stop being exposed.
  if (Object.keys(adminPatch).length > 0) {
    await getDb()
      .collection('adminConfig')
      .doc('global')
      .set(adminPatch, { merge: true })
    const strip: Record<string, unknown> = {}
    for (const k of Object.keys(adminPatch)) strip[k] = FieldValue.delete()
    await getDb()
      .collection('appConfig')
      .doc('global')
      .set(strip, { merge: true })
  }
  // Reflect a kill-switch change in this instance's cache immediately so
  // the operator sees maintenance mode engage/disengage without waiting
  // out the 30s TTL.
  if (typeof body.killSwitch === 'boolean') {
    primeKillCache(body.killSwitch)
    await sendTelegramAlert(
      body.killSwitch
        ? '🟠 מצב תחזוקה (Kill-switch) הופעל ידנית. האתר והתוכנה חסומים למשתמשים.'
        : '✅ מצב תחזוקה (Kill-switch) כובה. השירות חזר לפעול.',
    )
  }
  // If the backup cadence changed, push the matching schedule to the
  // Cloudflare backup worker so it fires only when needed (one request
  // per due time) instead of polling. Best-effort: surfaced to the UI
  // but never fails the save.
  let backupCron: { synced: boolean; cron: string; error?: string } | undefined
  if (patch.backupIntervalMinutes !== undefined) {
    backupCron = await syncBackupCron(patch.backupIntervalMinutes as number)
  }
  return res.status(200).json({ ok: true, ...(backupCron ? { backupCron } : {}) })
}

/* ── Backup admin actions ─────────────────────────────────────── */

/** Create a manual backup now (admin-only). */
async function handleAdminCreateBackup(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  try {
    const info = await createBackup('manual')
    return res.status(200).json({ ok: true, backup: info })
  } catch (e) {
    return res
      .status(500)
      .json({ ok: false, error: (e as Error)?.message || 'גיבוי נכשל' })
  }
}

const BACKUP_KEEP_AUTO = 30

/** Read the configured backup cadence in MINUTES (migrating older
 *  day-only configs). Defaults to a day. */
async function readBackupIntervalMinutes(): Promise<number> {
  try {
    const snap = await getDb().collection('appConfig').doc('global').get()
    const d = (snap.exists ? snap.data() : {}) as {
      backupIntervalMinutes?: number
      backupIntervalDays?: number
    }
    if (typeof d.backupIntervalMinutes === 'number' && d.backupIntervalMinutes >= 1) {
      return Math.round(d.backupIntervalMinutes)
    }
    if (typeof d.backupIntervalDays === 'number' && d.backupIntervalDays >= 1) {
      return Math.round(d.backupIntervalDays) * 1440
    }
  } catch {
    /* fall through to default */
  }
  return 1440
}

/**
 *  Run ONE auto-backup tick: if enough time has passed since the last
 *  auto snapshot, create a new one and prune to BACKUP_KEEP_AUTO. This
 *  is the single source of truth for "is a backup due", called both by
 *  the in-panel scheduler (every minute, while the admin is logged in
 *  — enables sub-daily / minute cadences and quick testing) and as a
 *  twin of the daily Vercel cron (which covers when nobody's looking).
 *
 *  Due-check uses a skew margin so a tick that fires a hair BEFORE the
 *  exact interval boundary still counts as due — that off-by-seconds gap
 *  (snapshot is written seconds after the tick starts; the next tick can
 *  fire microseconds early) is exactly what made the daily cron skip
 *  every other day and look "stuck after the first backup".
 */
async function handleAdminRunAutoBackup(
  req: VercelRequest,
  res: VercelResponse,
) {
  // Two ways in:
  //   1) An admin in the panel (verifyAdmin2FA) — the in-panel heartbeat.
  //   2) A server-side scheduler with the shared secret — this is what
  //      makes sub-daily backups run with NO device open at all (Vercel's
  //      own cron only fires once a day on the current plan, so an
  //      external pinger hits this every N minutes with the secret).
  const auth = req.headers['authorization']
  const bodySecret = (req.body as { secret?: string })?.secret
  // Accept EITHER configured secret — CRON_SECRET (used by Vercel's own
  // cron) OR BACKUP_TRIGGER_SECRET (the dedicated backup-worker secret).
  // A plain `A || B` would only ever check CRON_SECRET when it's set, so
  // the worker's BACKUP_TRIGGER_SECRET was being ignored → 403.
  const secrets = [
    process.env.CRON_SECRET,
    process.env.BACKUP_TRIGGER_SECRET,
  ].filter((s): s is string => !!s)
  const viaSecret = secrets.some(
    (s) => auth === `Bearer ${s}` || bodySecret === s,
  )
  if (!viaSecret && !(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  try {
    const intervalMinutes = await readBackupIntervalMinutes()
    const intervalMs = intervalMinutes * 60_000
    const r2 = getBackupR2()
    const listed = await r2.send(
      new ListObjectsV2Command({
        Bucket: BACKUP_BUCKET,
        Prefix: `${BACKUP_PREFIX}auto-`,
      }),
    )
    const autos = (listed.Contents || [])
      .filter((o) => o.Key)
      .sort(
        (a, b) =>
          (b.LastModified?.getTime() || 0) - (a.LastModified?.getTime() || 0),
      )
    const newest = autos[0]?.LastModified?.getTime() || 0
    const ageMs = newest ? Date.now() - newest : Infinity
    // Tolerate clock/scheduler jitter: due slightly before the exact mark.
    const skew = Math.max(5_000, Math.min(intervalMs * 0.1, 6 * 60 * 60 * 1000))

    if (newest && ageMs < intervalMs - skew) {
      return res.status(200).json({
        ok: true,
        created: false,
        skipped: true,
        intervalMinutes,
        lastAutoAt: new Date(newest).toISOString(),
        nextDueInMs: Math.max(0, intervalMs - ageMs),
      })
    }

    const info = await createBackup('auto')

    // Prune: keep the newest BACKUP_KEEP_AUTO (we just added one, so
    // delete everything in the OLD list beyond KEEP-1).
    let pruned = 0
    for (const o of autos.slice(BACKUP_KEEP_AUTO - 1)) {
      if (!o.Key) continue
      try {
        await r2.send(
          new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: o.Key }),
        )
        pruned += 1
      } catch {
        /* best effort */
      }
    }

    // Telegram alert on a real auto-backup, if the admin enabled it.
    try {
      const cfgSnap = await getDb().collection('appConfig').doc('global').get()
      const notify =
        (cfgSnap.exists ? cfgSnap.data() : undefined)?.backupNotify === true
      if (notify) {
        await sendTelegramAlert(
          `💾 גיבוי אוטומטי בוצע\n${info.docCount.toLocaleString()} מסמכים · ${(
            info.sizeBytes / 1024
          ).toFixed(0)} KB`,
          {
            // Inline button → expands the message into a per-collection
            // breakdown when pressed (handled by the telegram-webhook
            // action). callback_data carries the backup key (well under
            // Telegram's 64-byte cap).
            replyMarkup: {
              inline_keyboard: [
                [{ text: '📊 פירוט הגיבוי', callback_data: `bksum:${info.key}` }],
              ],
            },
          },
        )
      }
    } catch {
      /* alert is best-effort; never fail the backup over it */
    }

    return res.status(200).json({
      ok: true,
      created: true,
      intervalMinutes,
      pruned,
      backup: info,
    })
  } catch (e) {
    return res
      .status(500)
      .json({ ok: false, error: (e as Error)?.message || 'גיבוי אוטומטי נכשל' })
  }
}

/** List every backup in R2 with date + size + type. */
async function handleAdminListBackups(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  try {
    const out = await getBackupR2().send(
      new ListObjectsV2Command({ Bucket: BACKUP_BUCKET, Prefix: BACKUP_PREFIX }),
    )
    const backups = (out.Contents || [])
      .map((o) => {
        const key = o.Key || ''
        const fname = key.slice(BACKUP_PREFIX.length)
        const type = fname.split('-')[0] || 'auto' // manual | auto | prerestore
        return {
          key,
          type,
          sizeBytes: o.Size || 0,
          createdAt: o.LastModified
            ? new Date(o.LastModified).toISOString()
            : null,
        }
      })
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    const totalBytes = backups.reduce((s, b) => s + b.sizeBytes, 0)
    return res
      .status(200)
      .json({ ok: true, backups, count: backups.length, totalBytes })
  } catch (e) {
    return res
      .status(500)
      .json({ ok: false, error: (e as Error)?.message || 'טעינה נכשלה' })
  }
}

/** Delete a single backup (step-up gated — destructive). */
async function handleAdminDeleteBackup(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const key = (req.body as { key?: string })?.key
  if (typeof key !== 'string' || !key.startsWith(BACKUP_PREFIX)) {
    return res.status(400).json({ ok: false, error: 'invalid key' })
  }
  await getBackupR2().send(
    new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: key }),
  )
  return res.status(200).json({ ok: true })
}

/** Short-lived presigned download URL for a backup (admin-only). */
async function handleAdminDownloadBackup(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const key = (req.body as { key?: string })?.key
  if (typeof key !== 'string' || !key.startsWith(BACKUP_PREFIX)) {
    return res.status(400).json({ ok: false, error: 'invalid key' })
  }
  // Force a real file download (not an in-browser JSON view) by setting
  // Content-Disposition on the presigned response.
  const filename = key.slice(BACKUP_PREFIX.length) || 'backup.json'
  const url = await getSignedUrl(
    getBackupR2(),
    new GetObjectCommand({
      Bucket: BACKUP_BUCKET,
      Key: key,
      ResponseContentDisposition: `attachment; filename="${filename}"`,
      ResponseContentType: 'application/json',
    }),
    { expiresIn: 600 },
  )
  return res.status(200).json({ ok: true, url })
}

/** Upload a backup JSON file (e.g. one previously downloaded) back into
 *  R2 so it shows in the list and can be restored. Validates structure
 *  + caps size. Admin-only (2FA); restoring it still needs step-up. */
async function handleAdminUploadBackup(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const content = (req.body as { content?: string })?.content
  if (typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ ok: false, error: 'קובץ ריק' })
  }
  if (Buffer.byteLength(content, 'utf8') > 6 * 1024 * 1024) {
    return res
      .status(400)
      .json({ ok: false, error: 'הקובץ גדול מדי (מקסימום 6MB דרך ההעלאה)' })
  }
  let parsed: BackupPayload
  try {
    parsed = JSON.parse(content) as BackupPayload
  } catch {
    return res.status(400).json({ ok: false, error: 'קובץ אינו JSON תקין' })
  }
  if (!parsed || !Array.isArray(parsed.docs)) {
    return res
      .status(400)
      .json({ ok: false, error: 'הקובץ אינו גיבוי תקין (חסר docs)' })
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const key = `${BACKUP_PREFIX}uploaded-${stamp}.json`
  await getBackupR2().send(
    new PutObjectCommand({
      Bucket: BACKUP_BUCKET,
      Key: key,
      Body: content,
      ContentType: 'application/json',
    }),
  )
  return res.status(200).json({ ok: true, key, docCount: parsed.docs.length })
}

/** Read a backup from R2 and tally per-collection doc counts + meta.
 *  Shared by the admin-panel summary action and the Telegram drill-in
 *  button — both want the same "what's inside this snapshot" view. */
async function computeBackupSummary(key: string): Promise<{
  createdAt: string | null
  type: string | null
  docCount: number
  sizeBytes: number
  collections: Array<{ name: string; count: number }>
}> {
  const obj = await getBackupR2().send(
    new GetObjectCommand({ Bucket: BACKUP_BUCKET, Key: key }),
  )
  const text = await (
    obj.Body as { transformToString: () => Promise<string> }
  ).transformToString()
  const payload = JSON.parse(text) as BackupPayload
  const counts: Record<string, number> = {}
  for (const d of payload.docs || []) {
    // The top path segment is the (top-level) collection name; nested
    // docs (e.g. notes) are grouped under their nearest collection id.
    const segs = (d.path || '').split('/')
    const col = segs.length >= 2 ? segs[segs.length - 2] : segs[0] || '—'
    counts[col] = (counts[col] || 0) + 1
  }
  const collections = Object.entries(counts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
  return {
    createdAt: payload.createdAt || null,
    type: payload.type || null,
    docCount: payload.docCount ?? (payload.docs || []).length,
    sizeBytes: Buffer.byteLength(text, 'utf8'),
    collections,
  }
}

/** Newest snapshot key across all backup types — fallback for the
 *  Telegram button when the callback didn't carry a usable key. */
async function findNewestBackupKey(): Promise<string | null> {
  const listed = await getBackupR2().send(
    new ListObjectsV2Command({ Bucket: BACKUP_BUCKET, Prefix: BACKUP_PREFIX }),
  )
  const items = (listed.Contents || [])
    .filter((o) => o.Key)
    .sort(
      (a, b) =>
        (b.LastModified?.getTime() || 0) - (a.LastModified?.getTime() || 0),
    )
  return items[0]?.Key || null
}

/** Inspect a backup: per-collection document counts + metadata, so the
 *  admin can see exactly what a snapshot contains. */
async function handleAdminBackupSummary(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const key = (req.body as { key?: string })?.key
  if (typeof key !== 'string' || !key.startsWith(BACKUP_PREFIX)) {
    return res.status(400).json({ ok: false, error: 'invalid key' })
  }
  const summary = await computeBackupSummary(key)
  return res.status(200).json({ ok: true, ...summary })
}

/** Hebrew per-collection breakdown for the Telegram "פירוט" button. */
function formatBackupSummaryTelegram(s: {
  createdAt: string | null
  type: string | null
  docCount: number
  sizeBytes: number
  collections: Array<{ name: string; count: number }>
}): string {
  let when = '—'
  if (s.createdAt) {
    try {
      when = new Date(s.createdAt).toLocaleString('he-IL', {
        timeZone: 'Asia/Jerusalem',
      })
    } catch {
      when = s.createdAt
    }
  }
  const kb = (s.sizeBytes / 1024).toFixed(0)
  const lines = s.collections.map(
    (c) => `• ${c.name} — ${c.count.toLocaleString()}`,
  )
  return [
    '📊 פירוט הגיבוי',
    `🕒 ${when}`,
    `📦 סה"כ ${s.docCount.toLocaleString()} מסמכים · ${kb} KB`,
    '',
    ...(lines.length ? lines : ['(אין מסמכים)']),
  ].join('\n')
}

/** Telegram webhook — handles the inline-button presses on operational
 *  alerts (currently the backup "📊 פירוט" drill-in). Public URL, but
 *  protected by Telegram's secret-token header (set via setWebhook) AND
 *  a chat-id allowlist, so only the owner's alert chat can drive it.
 *  Always answers 200 so Telegram doesn't retry. */
async function handleTelegramWebhook(req: VercelRequest, res: VercelResponse) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET
  const got = req.headers['x-telegram-bot-api-secret-token']
  // Bad/absent secret → silently no-op (200) so a probe learns nothing.
  if (!secret || got !== secret) return res.status(200).json({ ok: true })
  const token = process.env.TELEGRAM_ALERT_BOT_TOKEN
  if (!token) return res.status(200).json({ ok: true })

  const update = (req.body || {}) as {
    callback_query?: {
      id: string
      data?: string
      message?: { message_id?: number; chat?: { id?: number | string } }
    }
  }
  const cq = update.callback_query
  if (!cq) return res.status(200).json({ ok: true })

  const tg = (method: string, body: unknown) =>
    fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => undefined)
  const answer = (text?: string) =>
    tg('answerCallbackQuery', {
      callback_query_id: cq.id,
      ...(text ? { text } : {}),
    })

  // Only the configured alert chat may use these buttons.
  const chatId = cq.message?.chat?.id
  const allowedChat = process.env.TELEGRAM_ALERT_CHAT_ID
  if (allowedChat && String(chatId) !== String(allowedChat)) {
    await answer('לא מורשה')
    return res.status(200).json({ ok: true })
  }

  const data = String(cq.data || '')
  if (data.startsWith('bksum:')) {
    try {
      let key = data.slice('bksum:'.length)
      if (!key || !key.startsWith(BACKUP_PREFIX)) {
        key = (await findNewestBackupKey()) || ''
      }
      if (!key) {
        await answer('לא נמצא גיבוי')
        return res.status(200).json({ ok: true })
      }
      const summary = await computeBackupSummary(key)
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: cq.message?.message_id,
        text: formatBackupSummaryTelegram(summary),
        disable_web_page_preview: true,
      })
      await answer()
    } catch (e) {
      console.error('[telegram-webhook] bksum failed:', e)
      await answer('שגיאה בשליפת הפירוט')
    }
  } else {
    await answer()
  }
  return res.status(200).json({ ok: true })
}

/** Build the webhook URL from the request host so it ALWAYS points at a
 *  host that actually serves (Telegram doesn't follow redirects, so a
 *  www/non-www mismatch would silently break delivery). Falls back to
 *  the canonical base if the host header is absent. */
function telegramWebhookUrl(req: VercelRequest): string {
  const host =
    (req.headers['x-forwarded-host'] as string | undefined) ||
    (req.headers.host as string | undefined)
  const base = host ? `https://${host}` : WEBSITE_BASE
  return `${base}/api/paypal?action=telegram-webhook`
}

/** Call Telegram setWebhook with our endpoint + secret token. Shared by
 *  the admin action and the browser-link setup. */
async function registerTelegramWebhook(
  req: VercelRequest,
): Promise<{ ok: boolean; url: string; telegram: unknown; error?: string }> {
  const token = process.env.TELEGRAM_ALERT_BOT_TOKEN
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET
  if (!token) return { ok: false, url: '', telegram: null, error: 'TELEGRAM_ALERT_BOT_TOKEN missing' }
  if (!secret) return { ok: false, url: '', telegram: null, error: 'TELEGRAM_WEBHOOK_SECRET missing' }
  const url = telegramWebhookUrl(req)
  const r = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url,
      secret_token: secret,
      allowed_updates: ['callback_query'],
    }),
  })
  const telegram = await r.json().catch(() => ({}))
  return { ok: true, url, telegram }
}

/** One-time setup: point the alert bot's webhook at this endpoint with
 *  a secret token, and subscribe ONLY to callback_query updates. Admin-
 *  gated; reads the token + secret from env so they never leave Vercel. */
async function handleAdminTelegramSetupWebhook(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const result = await registerTelegramWebhook(req)
  if (!result.ok) return res.status(400).json({ ok: false, error: result.error })
  return res.status(200).json({ ok: true, url: result.url, telegram: result.telegram })
}

/** Browser-friendly one-time setup: open
 *    /api/paypal?action=telegram-setup&secret=<TELEGRAM_WEBHOOK_SECRET>
 *  in a browser to register the webhook — no terminal/curl needed. The
 *  query secret must match the env secret (which only the operator
 *  knows), so it's a safe self-service trigger. GET-allowed. */
async function handleTelegramSetup(req: VercelRequest, res: VercelResponse) {
  const provided =
    typeof req.query.secret === 'string' ? req.query.secret : ''
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET
  if (!secret) {
    return res
      .status(400)
      .json({ ok: false, error: 'TELEGRAM_WEBHOOK_SECRET missing in env' })
  }
  if (!provided || provided !== secret) {
    return res.status(403).json({ ok: false, error: 'secret mismatch' })
  }
  const result = await registerTelegramWebhook(req)
  if (!result.ok) return res.status(400).json({ ok: false, error: result.error })
  return res.status(200).json({
    ok: true,
    message: 'Webhook registered. הכפתור יעבוד בגיבוי הבא.',
    url: result.url,
    telegram: result.telegram,
  })
}

/** Collections that are restored as a UNION (never purged), to avoid
 *  locking the admin out: restoring an old backup must not delete a
 *  passkey / gate created after that backup. */
const RESTORE_NEVER_PURGE = new Set(['adminCredentials', 'adminSecurity'])

/** Restore a backup so the database EXACTLY matches the snapshot
 *  (step-up gated — DANGEROUS). For every collection the backup
 *  captured it: (a) upserts all backed-up docs, and (b) DELETES any
 *  current doc in those collections that wasn't in the backup — so
 *  items created after the backup are removed. Always snapshots the
 *  current state first ("prerestore") so the operation is reversible.
 *  admin-auth collections are union-only (never purged) to prevent a
 *  lockout. Collections the backup did NOT capture are left untouched. */
async function handleAdminRestoreBackup(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const key = (req.body as { key?: string })?.key
  if (typeof key !== 'string' || !key.startsWith(BACKUP_PREFIX)) {
    return res.status(400).json({ ok: false, error: 'invalid key' })
  }
  // 1) Safety snapshot of the current state before we touch anything.
  let safetyBackupKey = ''
  try {
    safetyBackupKey = (await createBackup('prerestore')).key
  } catch {
    /* if the safety snapshot fails, still proceed — the chosen backup
       is the user's explicit intent. */
  }
  // 2) Fetch + parse the chosen backup.
  const obj = await getBackupR2().send(
    new GetObjectCommand({ Bucket: BACKUP_BUCKET, Key: key }),
  )
  const text = await (obj.Body as { transformToString: () => Promise<string> }).transformToString()
  const payload = JSON.parse(text) as BackupPayload
  if (!Array.isArray(payload.docs)) {
    return res.status(400).json({ ok: false, error: 'גיבוי פגום' })
  }
  const db = getDb()
  const backupPaths = new Set(
    payload.docs.map((d) => d?.path).filter((p): p is string => typeof p === 'string'),
  )

  // Which collections does this backup own? Prefer the recorded list;
  // fall back to deriving it from the doc paths (older backups).
  const ownedCollections =
    Array.isArray(payload.collections) && payload.collections.length
      ? payload.collections
      : [...new Set(
          [...backupPaths].map((p) => {
            const segs = p.split('/')
            return segs.length >= 2 ? segs[segs.length - 2] : segs[0]
          }),
        )]

  // 3) PURGE: delete current docs (in the owned collections) that are
  //    NOT in the backup — except the admin-auth carve-out.
  let deleted = 0
  const CHUNK = 400
  for (const name of ownedCollections) {
    if (RESTORE_NEVER_PURGE.has(name)) continue
    let snap
    try {
      snap = await db.collectionGroup(name).get()
    } catch {
      continue // unknown / unqueryable collection — skip
    }
    const stale = snap.docs.filter((d) => !backupPaths.has(d.ref.path))
    for (let i = 0; i < stale.length; i += CHUNK) {
      const batch = db.batch()
      for (const d of stale.slice(i, i + CHUNK)) {
        batch.delete(d.ref)
        deleted += 1
      }
      await batch.commit()
    }
  }

  // 4) UPSERT: write every backed-up doc back (Firestore batch ≤ 500).
  let restored = 0
  for (let i = 0; i < payload.docs.length; i += CHUNK) {
    const batch = db.batch()
    for (const item of payload.docs.slice(i, i + CHUNK)) {
      if (!item || typeof item.path !== 'string') continue
      batch.set(
        db.doc(item.path),
        reviveFromBackup(item.data) as FirebaseFirestore.DocumentData,
      )
      restored += 1
    }
    await batch.commit()
  }

  await sendTelegramAlert(
    `♻️ בוצע שחזור גיבוי\n${restored} מסמכים שוחזרו, ${deleted} נמחקו (חדשים יותר)\nמ-${key}\n(גיבוי בטיחות נשמר: ${safetyBackupKey || 'לא נוצר'})`,
  )
  return res.status(200).json({
    ok: true,
    restored,
    deleted,
    total: payload.docs.length,
    safetyBackupKey,
  })
}

/* ── Client error logs (admin views of the aggregated clientErrors) ── */

/** Grouped list: one row per unique error, newest first. No samples. */
async function handleAdminListClientErrors(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb().collection('clientErrors').get()
  const errors = snap.docs
    .map((d) => {
      const x = d.data() as Record<string, unknown>
      return {
        fingerprint: d.id,
        level: x.level || 'error',
        message: x.message || '',
        count: x.count || 0,
        deviceCount: x.deviceCount || 0,
        firstSeenAt: x.firstSeenAt || null,
        lastSeenAt: x.lastSeenAt || null,
        lastVersion: x.lastVersion || '?',
        lastPlatform: x.lastPlatform || '?',
        resolved: x.resolved === true,
      }
    })
    .sort((a, b) =>
      String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')),
    )
  const open = errors.filter((e) => !e.resolved).length
  return res.status(200).json({ ok: true, errors, count: errors.length, open })
}

/** Full dump of EVERY error group with per-OS breakdown + occurrence
 *  samples — powers the admin "download error report" button. One call,
 *  everything, so the downloaded file is self-contained for analysis. */
async function handleAdminExportClientErrors(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb().collection('clientErrors').get()
  const errors = snap.docs
    .map((d) => {
      const x = d.data() as Record<string, unknown>
      const platforms = (x.platforms as Record<string, number>) || {}
      const devicesByPlatform =
        (x.devicesByPlatform as Record<string, string[]>) || {}
      const deviceCountByPlatform: Record<string, number> = {}
      for (const [k, v] of Object.entries(devicesByPlatform)) {
        deviceCountByPlatform[k] = Array.isArray(v) ? v.length : 0
      }
      const samples = Array.isArray(x.samples) ? x.samples : []
      return {
        fingerprint: d.id,
        level: x.level || 'error',
        message: x.message || '',
        count: x.count || 0,
        deviceCount: x.deviceCount || 0,
        firstSeenAt: x.firstSeenAt || null,
        lastSeenAt: x.lastSeenAt || null,
        lastVersion: x.lastVersion || '?',
        lastPlatform: x.lastPlatform || '?',
        resolved: x.resolved === true,
        // Per-OS: how many times (occurrences) + how many distinct devices.
        platforms,
        deviceCountByPlatform,
        // Rolling sample of individual occurrences (each carries at /
        // platform / appVersion / deviceId / email / stack / context).
        occurrences: samples,
      }
    })
    .sort((a, b) =>
      String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')),
    )
  return res.status(200).json({
    ok: true,
    generatedAt: new Date().toISOString(),
    totalErrors: errors.length,
    openErrors: errors.filter((e) => !e.resolved).length,
    errors,
  })
}

/** Full detail for one error group, including sample occurrences. */
async function handleAdminGetClientError(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const fp = String((req.body as { fingerprint?: string })?.fingerprint || '')
  if (!fp) return res.status(400).json({ ok: false, error: 'fingerprint' })
  const snap = await getDb().collection('clientErrors').doc(fp).get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'not found' })
  return res.status(200).json({ ok: true, error: { id: snap.id, ...snap.data() } })
}

/** Mark an error resolved / unresolved (low-risk toggle, 2FA). */
async function handleAdminResolveClientError(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { fingerprint?: string; resolved?: boolean }
  const fp = String(body.fingerprint || '')
  if (!fp) return res.status(400).json({ ok: false, error: 'fingerprint' })
  await getDb()
    .collection('clientErrors')
    .doc(fp)
    .set({ resolved: body.resolved === true }, { merge: true })
  return res.status(200).json({ ok: true })
}

/** Delete one error group (step-up). */
async function handleAdminDeleteClientError(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const fp = String((req.body as { fingerprint?: string })?.fingerprint || '')
  if (!fp) return res.status(400).json({ ok: false, error: 'fingerprint' })
  await getDb().collection('clientErrors').doc(fp).delete()
  return res.status(200).json({ ok: true })
}

/** Clear ALL error logs (step-up). Batched delete. */
async function handleAdminClearClientErrors(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const db = getDb()
  const snap = await db.collection('clientErrors').get()
  let deleted = 0
  const CHUNK = 400
  for (let i = 0; i < snap.docs.length; i += CHUNK) {
    const batch = db.batch()
    for (const d of snap.docs.slice(i, i + CHUNK)) {
      batch.delete(d.ref)
      deleted += 1
    }
    await batch.commit()
  }
  return res.status(200).json({ ok: true, deleted })
}

/** Broadcast a "upload your error log now" command to online clients — the
 *  SAME realtime-doc pattern as the usage pull (handleAdminIssueUsagePull):
 *  one write to appConfig/logPullCommand; connected desktops listening via
 *  onSnapshot react once (no polling), upload their logs and clear the local
 *  file. Offline clients pick it up on their next launch (first snapshot). */
async function handleAdminRequestLogPull(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  await getDb()
    .collection('appConfig')
    .doc('logPullCommand')
    .set({ issuedAt: new Date().toISOString(), issuedBy: 'admin' })
  return res.status(200).json({ ok: true })
}

/* ── Audio-sync telemetry (opt-in, for engine tuning) — R2 edition ──────────
 *  The desktop app stages a full anonymized snapshot per sync (every candidate's
 *  metrics + run context + the raw acoustic fingerprints) and uploads it STRAIGHT
 *  to Cloudflare R2 under `sync-telemetry/` (see api/revisions.ts sync-telemetry-
 *  init). The admin "לוגים" tab downloads a MANIFEST: every object's key + a
 *  short-lived presigned GET URL (option ב — lightweight, no serverless memory
 *  limit even with heavy fingerprints; the files are fetched from R2 directly).
 *  Manifest = 2FA; clear (delete every object) = step-up.
 * ────────────────────────────────────────────────────────────────────────── */
const SYNC_TELE_PREFIX = 'sync-telemetry/'
const SYNC_TELE_MAX = 20_000 // safety cap on objects manifested/deleted per call

async function listSyncTelemetryObjects(): Promise<
  { key: string; size: number }[]
> {
  const out: { key: string; size: number }[] = []
  let token: string | undefined
  do {
    const r = await getBackupR2().send(
      new ListObjectsV2Command({
        Bucket: BACKUP_BUCKET,
        Prefix: SYNC_TELE_PREFIX,
        ContinuationToken: token,
      }),
    )
    for (const o of r.Contents || []) {
      if (!o.Key || o.Key.endsWith('/')) continue // skip folder markers
      out.push({ key: o.Key, size: o.Size || 0 })
      if (out.length >= SYNC_TELE_MAX) return out
    }
    token = r.IsTruncated ? r.NextContinuationToken : undefined
  } while (token)
  return out
}

async function handleAdminSyncTelemetryExport(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const objs = await listSyncTelemetryObjects()
  const TTL = 6 * 60 * 60 // 6h — long enough to download the whole set
  const events: { key: string; url: string; size: number }[] = []
  const fingerprints: { hash: string; url: string; size: number }[] = []
  const timelines: { key: string; url: string; size: number }[] = []
  for (const o of objs) {
    const url = await getSignedUrl(
      getBackupR2(),
      new GetObjectCommand({ Bucket: BACKUP_BUCKET, Key: o.key }),
      { expiresIn: TTL },
    )
    if (o.key.startsWith(`${SYNC_TELE_PREFIX}fingerprints/`)) {
      const hash = o.key.split('/').pop()?.replace(/\.bin\.gz$/, '') || ''
      fingerprints.push({ hash, url, size: o.size })
    } else if (o.key.startsWith(`${SYNC_TELE_PREFIX}events/`)) {
      events.push({ key: o.key, url, size: o.size })
    } else if (o.key.startsWith(`${SYNC_TELE_PREFIX}timelines/`)) {
      timelines.push({ key: o.key, url, size: o.size })
    }
  }
  events.sort((a, b) => b.key.localeCompare(a.key)) // newest date first
  return res.status(200).json({
    ok: true,
    events,
    fingerprints,
    timelines,
    count: events.length,
    fingerprintCount: fingerprints.length,
    timelineCount: timelines.length,
    truncated: objs.length >= SYNC_TELE_MAX,
    urlTtlSeconds: TTL,
    exportedAt: new Date().toISOString(),
  })
}

/* ── Admin: coupon management (step-up gated like every mutation) ── */
async function handleAdminListCoupons(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb().collection('coupons').get()
  const coupons = snap.docs
    .map((d) => {
      const c = d.data() as CouponDoc
      return {
        code: d.id,
        pct: c.pct,
        plans: c.plans || 'both',
        duration: c.duration === 'first' ? 'first' : 'forever',
        active: c.active !== false,
        expiresAt: c.expiresAt || null,
        maxUses: c.maxUses || null,
        usedCount: c.usedCount || 0,
        note: c.note || '',
        createdAt: c.createdAt || '',
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return res.status(200).json({ ok: true, coupons })
}

async function handleAdminCreateCoupon(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const b = (req.body || {}) as {
    code?: string
    pct?: number
    plans?: string
    duration?: string
    expiresAt?: number | null
    maxUses?: number | null
    note?: string
  }
  const code = normCouponCode(String(b.code || ''))
  if (!code) {
    return res
      .status(400)
      .json({ ok: false, error: 'קוד לא תקין (3–32 תווים: A-Z, 0-9, מקף)' })
  }
  const pct = Math.round(Number(b.pct) || 0)
  if (!(pct >= 1 && pct <= COUPON_MAX_PCT)) {
    return res
      .status(400)
      .json({ ok: false, error: `אחוז הנחה חייב להיות בין 1 ל-${COUPON_MAX_PCT}` })
  }
  const plans =
    b.plans === 'monthly' || b.plans === 'yearly' ? b.plans : 'both'
  const duration = b.duration === 'first' ? 'first' : 'forever'
  const doc: CouponDoc = {
    code,
    pct,
    plans,
    duration,
    active: true,
    expiresAt:
      typeof b.expiresAt === 'number' && b.expiresAt > Date.now()
        ? b.expiresAt
        : null,
    maxUses:
      typeof b.maxUses === 'number' && b.maxUses > 0
        ? Math.min(100000, Math.round(b.maxUses))
        : null,
    usedCount: 0,
    note: String(b.note || '').slice(0, 200),
    createdAt: new Date().toISOString(),
  }
  const ref = getDb().collection('coupons').doc(code)
  if ((await ref.get()).exists) {
    return res.status(400).json({ ok: false, error: 'קוד כזה כבר קיים' })
  }
  await ref.set(doc)
  return res.status(200).json({ ok: true })
}

async function handleAdminSetCouponActive(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const b = (req.body || {}) as { code?: string; active?: boolean }
  const code = normCouponCode(String(b.code || ''))
  if (!code) return res.status(400).json({ ok: false, error: 'קוד לא תקין' })
  await getDb()
    .collection('coupons')
    .doc(code)
    .set({ active: b.active === true }, { merge: true })
  return res.status(200).json({ ok: true })
}

async function handleAdminDeleteCoupon(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const b = (req.body || {}) as { code?: string }
  const code = normCouponCode(String(b.code || ''))
  if (!code) return res.status(400).json({ ok: false, error: 'קוד לא תקין' })
  const ref = getDb().collection('coupons').doc(code)
  // best-effort purge of the uses subcollection (bounded)
  const uses = await ref.collection('uses').limit(500).get()
  for (const d of uses.docs) await d.ref.delete()
  await ref.delete()
  return res.status(200).json({ ok: true })
}

/* On-demand version of the cron storage janitor (see
 * api/cron/expiry-reminders.ts runStorageJanitor): aborts incomplete
 * multipart uploads and deletes orphaned round/delivery media, both
 * older than 48h. The daily cron gives the automatic guarantee; this
 * button lets the admin clean NOW after spotting garbage on the
 * dashboard. */
async function handleAdminStorageCleanup(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const GRACE_MS = 48 * 60 * 60 * 1000
  const cutoff = Date.now() - GRACE_MS
  const r2 = getBackupR2()

  let multipartsAborted = 0
  let keyMarker: string | undefined
  let idMarker: string | undefined
  do {
    const r = await r2.send(
      new ListMultipartUploadsCommand({
        Bucket: BACKUP_BUCKET,
        KeyMarker: keyMarker,
        UploadIdMarker: idMarker,
      }),
    )
    for (const u of r.Uploads || []) {
      if (!u.Key || !u.UploadId) continue
      const t = u.Initiated ? new Date(u.Initiated).getTime() : 0
      if (t && t > cutoff) continue
      try {
        await r2.send(
          new AbortMultipartUploadCommand({
            Bucket: BACKUP_BUCKET,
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

  const referenced = new Set<string>()
  const projSnap = await getDb().collection('revisionProjects').get()
  for (const d of projSnap.docs) {
    const k = (d.data() as { r2Key?: string }).r2Key
    if (k) referenced.add(k)
  }
  const delivSnap = await getDb().collection('deliveries').get()
  for (const d of delivSnap.docs) {
    const videos = (d.data() as { videos?: Array<{ r2Key?: string }> }).videos
    for (const v of videos || []) if (v?.r2Key) referenced.add(v.r2Key)
  }

  let orphansDeleted = 0
  let orphanBytes = 0
  let token: string | undefined
  do {
    const r = await r2.send(
      new ListObjectsV2Command({ Bucket: BACKUP_BUCKET, ContinuationToken: token }),
    )
    for (const o of r.Contents || []) {
      const key = o.Key || ''
      const isMedia = /^([^/]+\/(videos|finals)\/|videos\/)/.test(key)
      if (!isMedia || referenced.has(key)) continue
      const t = o.LastModified ? new Date(o.LastModified).getTime() : 0
      if (t && t > cutoff) continue
      try {
        await r2.send(
          new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: key }),
        )
        orphansDeleted += 1
        orphanBytes += o.Size || 0
      } catch {
        /* keep sweeping */
      }
    }
    token = r.IsTruncated ? r.NextContinuationToken : undefined
  } while (token)

  return res
    .status(200)
    .json({ ok: true, multipartsAborted, orphansDeleted, orphanBytes })
}

// ─────────────────────────────────────────────────────────────────────
// Per-user storage manager (admin Users tab)
//
// Three actions:
//   admin-users-storage      — one full-bucket scan; used bytes+count per
//                              user (keyed by the first path segment = uid)
//                              plus the pro/trial quota so the client can
//                              show "used / allocated" next to every user.
//   admin-list-user-storage  — list every object under a single user's
//                              {uid}/ prefix: name, folder, size, time.
//   admin-delete-user-object — delete one object from R2 (step-up gated)
//                              AND reconcile the referencing Firestore doc
//                              so quota + the app stay consistent.
// ─────────────────────────────────────────────────────────────────────

const STORAGE_GB_PP = 1024 * 1024 * 1024

/** Pro / trial storage allotment in bytes (admin-config override → default). */
async function getProTrialQuotaBytes(): Promise<{
  proBytes: number
  trialBytes: number
}> {
  let proGb = 100
  let trialGb = 1.5
  try {
    const [adminSnap, legacySnap] = await Promise.all([
      getDb().collection('adminConfig').doc('global').get(),
      getDb().collection('appConfig').doc('global').get(),
    ])
    const ad = (adminSnap.exists ? adminSnap.data() : {}) as {
      proStorageGb?: number
      trialStorageGb?: number
    }
    const lg = (legacySnap.exists ? legacySnap.data() : {}) as {
      proStorageGb?: number
      trialStorageGb?: number
    }
    const p = ad.proStorageGb ?? lg.proStorageGb
    const t = ad.trialStorageGb ?? lg.trialStorageGb
    if (typeof p === 'number' && p > 0) proGb = p
    if (typeof t === 'number' && t > 0) trialGb = t
  } catch {
    /* defaults */
  }
  return {
    proBytes: Math.round(proGb * STORAGE_GB_PP),
    trialBytes: Math.round(trialGb * STORAGE_GB_PP),
  }
}

/** The uid that "owns" an R2 key. Current layout is `{uid}/...`; the
 *  legacy `videos/{uid}/` and `notes/{uid}/` shapes keep the uid in the
 *  SECOND segment. Returns '' for anything unrecognizable. */
function uidFromStorageKey(key: string): string {
  const parts = (key || '').split('/')
  if (parts.length < 2) return ''
  if ((parts[0] === 'videos' || parts[0] === 'notes') && parts[1]) {
    return parts[1]
  }
  return parts[0] || ''
}

/** Strip the `{ts}-{rand}-` prefix our key builders prepend, leaving the
 *  original (sanitized) file name the user uploaded. */
function humanNameFromStorageKey(key: string): string {
  const base = (key || '').split('/').pop() || key || ''
  return base.replace(/^\d{10,}-[0-9a-f]{8,}-?/i, '') || base
}

/** Real "online / last seen" for the admin users list, from the Realtime
 *  Database presence tree the desktop app keeps (desktop `src/lib/presence.ts`):
 *  presence/{uid}/{deviceId} = { state: 'online'|'offline', at: server ms, v, p }.
 *  `at` = online since / went offline at. RTDB bills bytes, not reads — the
 *  whole tree is ~100 bytes per computer. Clients can't read it (rules);
 *  only this admin-gated endpoint can. */
const RTDB_URL =
  process.env.FIREBASE_DATABASE_URL ||
  'https://n-plus-64549-default-rtdb.europe-west1.firebasedatabase.app'
async function handleAdminPresence(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  type Dev = { state?: string; at?: number; v?: string; p?: string }
  const snap = await getDatabaseWithUrl(RTDB_URL, getFirebase()).ref('presence').get()
  const raw = (snap.val() || {}) as Record<string, Record<string, Dev>>
  const byUid: Record<
    string,
    {
      online: boolean
      lastSeen: number | null
      devices: { id: string; online: boolean; at: number | null; v?: string; p?: string }[]
    }
  > = {}
  for (const [uid, devs] of Object.entries(raw)) {
    const devices = Object.entries(devs || {}).map(([id, d]) => ({
      id,
      online: d?.state === 'online',
      at: typeof d?.at === 'number' ? d.at : null,
      v: d?.v,
      p: d?.p,
    }))
    const lastSeen = devices.reduce<number | null>(
      (m, d) => (d.at != null && (m == null || d.at > m) ? d.at : m),
      null,
    )
    byUid[uid] = { online: devices.some((d) => d.online), lastSeen, devices }
  }
  return res.status(200).json({ ok: true, byUid, serverNow: Date.now() })
}

/* ── Realtime Database cost guard ─────────────────────────────────
 *  RTDB bills BYTES — 10 GB/month downloaded and 1 GB stored are free, then
 *  $1 per GB downloaded and $5 per GB-month stored. The admin sets a monthly
 *  download cap (appConfig/global: rtdbMonthlyCapMb + rtdbAutoBlock). Crossing
 *  it locks the database AT THE SOURCE: the security rules become deny-all, so
 *  no client — patched or not — can read or write, and appConfig/global
 *  .rtdbBlocked tells apps not to connect at all. Checked on every admin look
 *  AND on regular traffic (maybeGuardRtdb), so it trips with nobody watching.
 *  Only presence lives in RTDB: a block never breaks the app — the users list
 *  just falls back to the launch-time stamp. */
// MUST mirror the desktop repo's database.rules.json.
const PRESENCE_RULES = {
  rules: {
    '.read': false,
    '.write': false,
    presence: {
      $uid: {
        $device: {
          '.write': 'auth != null && auth.uid === $uid && $device.matches(/^[a-f0-9]{16,64}$/)',
          '.validate': "newData.hasChildren(['state', 'at'])",
          state: { '.validate': "newData.val() === 'online' || newData.val() === 'offline'" },
          at: { '.validate': 'newData.isNumber() && newData.val() <= now + 60000' },
          v: { '.validate': 'newData.isString() && newData.val().length <= 32' },
          p: { '.validate': 'newData.isString() && newData.val().length <= 16' },
          $other: { '.validate': false },
        },
      },
    },
  },
}
const LOCKED_RULES = { rules: { '.read': false, '.write': false } }
const RTDB_FREE_DOWNLOAD_BYTES = 10 * 1024 ** 3
const RTDB_FREE_STORAGE_BYTES = 1024 ** 3
const RTDB_USD_PER_GB_DOWNLOAD = 1
const RTDB_USD_PER_GB_STORED = 5

async function setRtdbLocked(locked: boolean): Promise<void> {
  await getDatabaseWithUrl(RTDB_URL, getFirebase()).setRules(
    JSON.stringify(locked ? LOCKED_RULES : PRESENCE_RULES),
  )
}

type MonitoringSeries = {
  points?: Array<{ value?: { int64Value?: string; doubleValue?: number } }>
}
const pointValue = (p: { value?: { int64Value?: string; doubleValue?: number } }) =>
  p.value?.int64Value != null ? Number(p.value.int64Value) : p.value?.doubleValue || 0

/** One Cloud Monitoring query (any metric — RTDB and Firestore). `sum` = total over [start, now]; `latest` =
 *  the newest point of every series, added up. null when it can't be read. */
async function monitoringMetric(
  projectId: string,
  token: string,
  metricType: string,
  startMs: number,
  mode: 'sum' | 'latest',
): Promise<number | null> {
  const end = new Date()
  const params = new URLSearchParams()
  params.set('filter', `metric.type="${metricType}"`)
  params.set('interval.startTime', new Date(startMs).toISOString())
  params.set('interval.endTime', end.toISOString())
  if (mode === 'sum') {
    const sec = Math.max(60, Math.floor((end.getTime() - startMs) / 1000))
    params.set('aggregation.alignmentPeriod', `${sec}s`)
    params.set('aggregation.perSeriesAligner', 'ALIGN_SUM')
    params.set('aggregation.crossSeriesReducer', 'REDUCE_SUM')
  }
  try {
    const r = await fetch(
      `https://monitoring.googleapis.com/v3/projects/${projectId}/timeSeries?${params.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!r.ok) return null
    const j = (await r.json()) as { timeSeries?: MonitoringSeries[] }
    let total = 0
    for (const ts of j.timeSeries || []) {
      const pts = ts.points || []
      if (mode === 'latest') total += pts.length ? pointValue(pts[0]) : 0
      else for (const pt of pts) total += pointValue(pt)
    }
    return total
  } catch {
    return null
  }
}

/** Project + OAuth token for Cloud Monitoring, from the Admin SDK credential
 *  (its scopes include cloud-platform, which covers monitoring.read). */
async function monitoringAuth(): Promise<{ projectId: string; token: string }> {
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}') as { project_id?: string }
  const cred = getFirebase().options.credential
  if (!cred) throw new Error('no credential')
  const { access_token: token } = await cred.getAccessToken()
  return { projectId: sa.project_id || 'n-plus-64549', token }
}

async function fetchRtdbUsage(): Promise<{
  configured: boolean
  error?: string
  monthBytes: number | null
  dayBytes: number | null
  connections: number | null
  storageBytes: number | null
  projectedMonthBytes: number | null
  costDownload: number
  costStorage: number
  costTotal: number
}> {
  const empty = {
    monthBytes: null,
    dayBytes: null,
    connections: null,
    storageBytes: null,
    projectedMonthBytes: null,
    costDownload: 0,
    costStorage: 0,
    costTotal: 0,
  }
  try {
    const { projectId, token } = await monitoringAuth()
    const now = Date.now()
    const d = new Date(now)
    const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
    const M = 'firebasedatabase.googleapis.com/'
    const [monthBytes, dayBytes, connections, storageBytes] = await Promise.all([
      monitoringMetric(projectId, token, M + 'network/sent_bytes_count', monthStart, 'sum'),
      monitoringMetric(projectId, token, M + 'network/sent_bytes_count', now - 86_400_000, 'sum'),
      monitoringMetric(projectId, token, M + 'network/active_connections', now - 15 * 60_000, 'latest'),
      monitoringMetric(projectId, token, M + 'storage/total_bytes', now - 6 * 3_600_000, 'latest'),
    ])
    const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
    const elapsedDays = Math.max(1 / 24, (now - monthStart) / 86_400_000)
    const projectedMonthBytes =
      monthBytes == null ? null : (monthBytes / elapsedDays) * daysInMonth
    const GB = 1024 ** 3
    const costDownload =
      projectedMonthBytes == null
        ? 0
        : (Math.max(0, projectedMonthBytes - RTDB_FREE_DOWNLOAD_BYTES) / GB) * RTDB_USD_PER_GB_DOWNLOAD
    const costStorage =
      storageBytes == null
        ? 0
        : (Math.max(0, storageBytes - RTDB_FREE_STORAGE_BYTES) / GB) * RTDB_USD_PER_GB_STORED
    return {
      configured: monthBytes != null,
      error: monthBytes == null ? 'Cloud Monitoring לא החזיר נתוני Realtime Database' : undefined,
      monthBytes,
      dayBytes,
      connections,
      storageBytes,
      projectedMonthBytes,
      costDownload,
      costStorage,
      costTotal: costDownload + costStorage,
    }
  } catch (err) {
    return { configured: false, error: String((err as Error)?.message || err), ...empty }
  }
}

async function readRtdbProtection(): Promise<{
  capMb: number
  autoBlock: boolean
  blocked: boolean
  blockedAt: string | null
  blockedReason: string | null
}> {
  const snap = await getDb().collection('appConfig').doc('global').get()
  const g = (snap.exists ? snap.data() : {}) as {
    rtdbMonthlyCapMb?: number
    rtdbAutoBlock?: boolean
    rtdbBlocked?: boolean
    rtdbBlockedAt?: string | null
    rtdbBlockedReason?: string | null
  }
  return {
    capMb:
      typeof g.rtdbMonthlyCapMb === 'number' && g.rtdbMonthlyCapMb > 0 ? g.rtdbMonthlyCapMb : 0,
    autoBlock: g.rtdbAutoBlock === true,
    blocked: g.rtdbBlocked === true,
    blockedAt: g.rtdbBlockedAt || null,
    blockedReason: g.rtdbBlockedReason || null,
  }
}

/** Lock the database if the guard is armed and this month's download crossed
 *  the cap. Pass `usage` when it was just fetched. */
async function runRtdbGuard(
  usage?: Awaited<ReturnType<typeof fetchRtdbUsage>>,
): Promise<{ cfg: Awaited<ReturnType<typeof readRtdbProtection>>; tripped: boolean }> {
  const cfg = await readRtdbProtection()
  if (!cfg.autoBlock || cfg.capMb <= 0 || cfg.blocked) return { cfg, tripped: false }
  const u = usage ?? (await fetchRtdbUsage())
  if (u.monthBytes == null || u.monthBytes < cfg.capMb * 1024 * 1024) {
    return { cfg, tripped: false }
  }
  await setRtdbLocked(true)
  const usedMb = Math.round(u.monthBytes / (1024 * 1024))
  const reason = `הורדה החודש ${usedMb.toLocaleString()} MB, התקרה ${cfg.capMb.toLocaleString()} MB`
  const at = new Date().toISOString()
  await getDb()
    .collection('appConfig')
    .doc('global')
    .set({ rtdbBlocked: true, rtdbBlockedAt: at, rtdbBlockedReason: reason }, { merge: true })
  cfg.blocked = true
  cfg.blockedAt = at
  cfg.blockedReason = reason
  await sendTelegramAlert(
    `🚨 מסד הנוכחות (Realtime Database) ננעל אוטומטית — ${reason}. התוכנה ממשיכה לעבוד, רק "מחובר עכשיו" מושבת. שחרור: דשבורד שרתים.`,
  ).catch(() => undefined)
  return { cfg, tripped: true }
}

/** The Firestore daily read/write ceiling (Settings → מתג חירום והגנת עלות):
 *  the SAME rule the dashboard applies when it loads (revisions.ts
 *  handleAdminUsage — 24h Monitoring counts vs the ceilings, trips the global
 *  kill switch), run here on regular traffic too so it trips with nobody
 *  watching. */
async function runFirestoreCeilingGuard(): Promise<boolean> {
  const snap = await getDb().collection('appConfig').doc('global').get()
  const g = (snap.exists ? snap.data() : {}) as {
    killSwitch?: boolean
    autoKill?: boolean
    dailyReadCeiling?: number
    dailyWriteCeiling?: number
  }
  const rc = typeof g.dailyReadCeiling === 'number' && g.dailyReadCeiling > 0 ? g.dailyReadCeiling : 0
  const wc = typeof g.dailyWriteCeiling === 'number' && g.dailyWriteCeiling > 0 ? g.dailyWriteCeiling : 0
  if (g.autoKill !== true || g.killSwitch === true || (rc === 0 && wc === 0)) return false
  const { projectId, token } = await monitoringAuth()
  const since = Date.now() - 86_400_000
  const [reads, writes] = await Promise.all([
    monitoringMetric(projectId, token, 'firestore.googleapis.com/document/read_count', since, 'sum'),
    monitoringMetric(projectId, token, 'firestore.googleapis.com/document/write_count', since, 'sum'),
  ])
  const overRead = rc > 0 && reads != null && reads >= rc
  const overWrite = wc > 0 && writes != null && writes >= wc
  if (!overRead && !overWrite) return false
  await getDb().collection('appConfig').doc('global').set({ killSwitch: true }, { merge: true })
  primeKillCache(true)
  const which = overRead
    ? `קריאות ${Math.round(reads!).toLocaleString()}/${rc.toLocaleString()}`
    : `כתיבות ${Math.round(writes!).toLocaleString()}/${wc.toLocaleString()}`
  await sendTelegramAlert(
    `🚨 מצב תחזוקה נדלק אוטומטית. נחצתה התקרה היומית (${which}). האתר והתוכנה חסומים עד שתכבה ידנית ב"הגדרות".`,
  ).catch(() => undefined)
  return true
}

let costGuardAt = 0
/** Both cost guards (Firestore daily ceiling, Realtime Database monthly cap)
 *  on regular traffic: at most every 10 min per server instance, bounded to
 *  2.5 s, never throws — the request it rides on is never affected. */
async function maybeGuardCosts(): Promise<void> {
  if (Date.now() - costGuardAt < 10 * 60_000) return
  costGuardAt = Date.now()
  await Promise.race([
    Promise.all([
      runFirestoreCeilingGuard().catch(() => false),
      runRtdbGuard().catch(() => null),
    ]),
    new Promise((r) => setTimeout(r, 2500)),
  ])
}

/** Admin dashboard: live RTDB usage + the guard's state (and a guard run). */
async function handleAdminRtdbUsage(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const usage = await fetchRtdbUsage()
  const { cfg, tripped } = await runRtdbGuard(usage)
  res.setHeader('Cache-Control', 'no-store')
  return res.status(200).json({
    ok: true,
    usage,
    protection: { ...cfg, tripped },
    free: { downloadBytes: RTDB_FREE_DOWNLOAD_BYTES, storageBytes: RTDB_FREE_STORAGE_BYTES },
  })
}

async function handleAdminUsersStorage(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const r2 = getBackupR2()
  const usageByUid: Record<string, { usedBytes: number; count: number }> = {}
  let scanned = 0
  let token: string | undefined
  do {
    const r = await r2.send(
      new ListObjectsV2Command({
        Bucket: BACKUP_BUCKET,
        ContinuationToken: token,
      }),
    )
    for (const o of r.Contents || []) {
      const key = o.Key || ''
      const uid = uidFromStorageKey(key)
      if (!uid) continue
      // Backups + telemetry live under their own top-level prefixes and
      // aren't user media — skip them so they don't inflate a "user".
      if (uid === 'backups' || uid === 'sync-telemetry') continue
      const cur = usageByUid[uid] || { usedBytes: 0, count: 0 }
      cur.usedBytes += o.Size || 0
      cur.count += 1
      usageByUid[uid] = cur
      scanned += 1
    }
    token = r.IsTruncated ? r.NextContinuationToken : undefined
  } while (token && scanned < 200_000)

  const { proBytes, trialBytes } = await getProTrialQuotaBytes()
  // Beta mode grants free users the full quota; when it's OFF a free
  // (non-trial, non-Pro) account is allotted 0. The client decides each
  // user's limit from its own plan state + this flag.
  let betaMode = false
  try {
    const cfg = await getDb().collection('appConfig').doc('global').get()
    betaMode = (cfg.exists ? cfg.data() : {})?.betaMode === true
  } catch {
    /* default false */
  }
  return res
    .status(200)
    .json({ ok: true, usageByUid, proBytes, trialBytes, betaMode })
}

interface UserStorageItem {
  id: string
  kind: 'round' | 'delivery' | 'other'
  name: string
  size: number
  lastModified: number
  count: number
  folder?: string
  roundId?: string
  deliveryId?: string
  key?: string
}

async function handleAdminListUserStorage(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const uid = String((req.body as { uid?: string })?.uid || '').trim()
  if (!uid) return res.status(400).json({ ok: false, error: 'uid required' })

  // 1) Ground truth: every real object under the user's prefix.
  const r2 = getBackupR2()
  const objMap = new Map<
    string,
    { size: number; lastModified: number; folder: string }
  >()
  let token: string | undefined
  do {
    const r = await r2.send(
      new ListObjectsV2Command({
        Bucket: BACKUP_BUCKET,
        Prefix: `${uid}/`,
        ContinuationToken: token,
      }),
    )
    for (const o of r.Contents || []) {
      const key = o.Key || ''
      if (!key) continue
      objMap.set(key, {
        size: o.Size || 0,
        lastModified: o.LastModified ? new Date(o.LastModified).getTime() : 0,
        folder: key.split('/')[1] || '',
      })
    }
    token = r.IsTruncated ? r.NextContinuationToken : undefined
  } while (token && objMap.size < 10_000)

  const db = getDb()
  const items: UserStorageItem[] = []
  const consumed = new Set<string>()

  // 2) Revision rounds — one item per round, folding in the round's own
  //    note media (reviewer screenshots + voice recordings) so a round
  //    reads as a single file, not a scatter of loose attachments.
  try {
    const roundsSnap = await db
      .collection('revisionProjects')
      .where('ownerUid', '==', uid)
      .limit(1000)
      .get()
    for (const d of roundsSnap.docs) {
      const r = d.data() as { r2Key?: string; status?: string }
      const noteKeys: string[] = []
      try {
        const notesSnap = await d.ref.collection('notes').get()
        for (const n of notesSnap.docs) {
          const nd = n.data() as {
            screenshotR2Key?: string
            audioR2Key?: string
          }
          if (nd.screenshotR2Key) noteKeys.push(nd.screenshotR2Key)
          if (nd.audioR2Key) noteKeys.push(nd.audioR2Key)
        }
      } catch {
        /* no notes */
      }
      const videoPresent = r.r2Key && objMap.has(r.r2Key)
      const presentNotes = noteKeys.filter((k) => objMap.has(k))
      if (!videoPresent && presentNotes.length === 0) continue

      let size = 0
      let lastModified = 0
      let count = 0
      let name = ''
      if (videoPresent && r.r2Key) {
        const info = objMap.get(r.r2Key)!
        size += info.size
        lastModified = Math.max(lastModified, info.lastModified)
        count += 1
        name = humanNameFromStorageKey(r.r2Key)
        consumed.add(r.r2Key)
      }
      for (const k of presentNotes) {
        const info = objMap.get(k)!
        size += info.size
        lastModified = Math.max(lastModified, info.lastModified)
        count += 1
        consumed.add(k)
      }
      items.push({
        id: `round:${d.id}`,
        kind: 'round',
        roundId: d.id,
        name: name || 'סבב תיקונים',
        size,
        lastModified,
        count,
      })
    }
  } catch (e) {
    console.warn('[admin-list-user-storage] rounds read warn:', e)
  }

  // 3) Deliveries — one item per final video (each is a standalone file).
  try {
    const delivSnap = await db
      .collection('deliveries')
      .where('ownerUid', '==', uid)
      .get()
    for (const d of delivSnap.docs) {
      const del = d.data() as {
        videos?: Array<{ r2Key?: string; name?: string }>
        status?: string
      }
      if (del.status === 'deleted') continue
      for (const v of del.videos || []) {
        if (!v.r2Key || !objMap.has(v.r2Key) || consumed.has(v.r2Key)) continue
        const info = objMap.get(v.r2Key)!
        items.push({
          id: `key:${v.r2Key}`,
          kind: 'delivery',
          key: v.r2Key,
          deliveryId: d.id,
          name: v.name || humanNameFromStorageKey(v.r2Key),
          size: info.size,
          lastModified: info.lastModified,
          count: 1,
        })
        consumed.add(v.r2Key)
      }
    }
  } catch (e) {
    console.warn('[admin-list-user-storage] deliveries read warn:', e)
  }

  // 4) Anything left in R2 that no doc references → loose object.
  for (const [key, info] of objMap) {
    if (consumed.has(key)) continue
    items.push({
      id: `key:${key}`,
      kind: 'other',
      key,
      name: humanNameFromStorageKey(key),
      folder: info.folder,
      size: info.size,
      lastModified: info.lastModified,
      count: 1,
    })
  }

  items.sort((a, b) => b.lastModified - a.lastModified)
  const usedBytes = items.reduce((s, i) => s + i.size, 0)
  return res
    .status(200)
    .json({ ok: true, items, usedBytes, count: items.length })
}

async function handleAdminDeleteUserObject(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as {
    uid?: string
    key?: string
    roundId?: string
    deliveryId?: string
    /** true → also remove the Firestore doc so it disappears from the
     *  user's app (not just freed from storage / archived). */
    purge?: boolean
  }
  const uid = String(body.uid || '').trim()
  const key = String(body.key || '').trim()
  const roundId = String(body.roundId || '').trim()
  const deliveryId = String(body.deliveryId || '').trim()
  const purge = body.purge === true
  if (!uid || (!key && !roundId && !deliveryId)) {
    return res
      .status(400)
      .json({ ok: false, error: 'uid + (key / roundId / deliveryId) required' })
  }

  const r2 = getBackupR2()
  const db = getDb()
  const delFromR2 = async (k: string) => {
    if (!k || uidFromStorageKey(k) !== uid) return
    await r2
      .send(new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: k }))
      .catch((e) =>
        console.warn('[admin-delete-user-object] r2 delete warn:', k, e),
      )
  }

  // ── Whole revision round: video + all its note media. ──
  //    purge → delete the round doc (+ notes) so it's gone from the app.
  //    else  → free storage but archive the round (keeps the record).
  if (roundId) {
    const ref = db.collection('revisionProjects').doc(roundId)
    const snap = await ref.get()
    const r = (snap.exists ? snap.data() : {}) as {
      ownerUid?: string
      r2Key?: string
    }
    if (snap.exists && r.ownerUid && r.ownerUid !== uid) {
      return res
        .status(400)
        .json({ ok: false, error: 'round does not belong to user' })
    }
    if (r.r2Key) await delFromR2(r.r2Key)
    try {
      const notesSnap = await ref.collection('notes').get()
      for (const n of notesSnap.docs) {
        const nd = n.data() as { screenshotR2Key?: string; audioR2Key?: string }
        if (nd.screenshotR2Key) await delFromR2(nd.screenshotR2Key)
        if (nd.audioR2Key) await delFromR2(nd.audioR2Key)
        if (purge) await n.ref.delete().catch(() => undefined)
      }
    } catch {
      /* no notes */
    }
    if (purge) {
      await ref.delete().catch(() => undefined)
    } else {
      await ref
        .update({
          status: 'archived',
          driveDeleted: true,
          updatedAt: Date.now(),
        })
        .catch(() => undefined)
    }
    return res.status(200).json({ ok: true })
  }

  // ── Delivery. purge → delete the whole delivery doc + every video's
  //    bytes (gone from the user's app). else → drop just this one video. ──
  if (deliveryId) {
    const ref = db.collection('deliveries').doc(deliveryId)
    const snap = await ref.get()
    const del = (snap.exists ? snap.data() : {}) as {
      ownerUid?: string
      videos?: Array<{ r2Key?: string }>
    }
    if (snap.exists && del.ownerUid && del.ownerUid !== uid) {
      return res
        .status(400)
        .json({ ok: false, error: 'delivery does not belong to user' })
    }
    if (purge) {
      for (const v of del.videos || []) if (v?.r2Key) await delFromR2(v.r2Key)
      await ref.delete().catch(() => undefined)
    } else {
      if (key) await delFromR2(key)
      const next = (del.videos || []).filter((v) => v?.r2Key !== key)
      await ref
        .update({ videos: next, updatedAt: Date.now() })
        .catch(() => undefined)
    }
    return res.status(200).json({ ok: true })
  }

  // ── Loose object (no owning doc). ──
  if (uidFromStorageKey(key) !== uid) {
    return res
      .status(400)
      .json({ ok: false, error: 'key does not belong to user' })
  }
  try {
    await r2.send(new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: key }))
  } catch (e) {
    console.error('[admin-delete-user-object] r2 delete failed:', key, e)
    return res.status(502).json({ ok: false, error: 'storage delete failed' })
  }
  return res.status(200).json({ ok: true })
}

async function handleAdminSyncTelemetryClear(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const objs = await listSyncTelemetryObjects()
  let deleted = 0
  for (const o of objs) {
    await getBackupR2().send(
      new DeleteObjectCommand({ Bucket: BACKUP_BUCKET, Key: o.key }),
    )
    deleted += 1
  }
  return res.status(200).json({ ok: true, deleted })
}

/* ── Announcement popup (site + app) ───────────────────────────────
 *  Config lives in appConfig/popup. The image is EITHER uploaded to R2
 *  (stored; served via a short-lived presigned URL straight from
 *  Cloudflare, so zero Vercel egress) OR a Drive link (not stored at
 *  all — we just convert it to a direct image URL and the client loads
 *  it from Google). get-popup is public; clients apply the frequency
 *  rule locally. */
const POPUP_DOC = 'popup'
function driveDirectImageUrl(url: string): string {
  const u = String(url || '').trim()
  if (!u) return ''
  const m =
    u.match(/\/d\/([a-zA-Z0-9_-]{10,})/) ||
    u.match(/[?&]id=([a-zA-Z0-9_-]{10,})/)
  if (m) return `https://drive.google.com/thumbnail?id=${m[1]}&sz=w1600`
  return u // assume already a direct image URL
}
async function popupImageUrl(cfg: {
  imageSource?: string
  imageKey?: string
  driveUrl?: string
}): Promise<string> {
  try {
    if (cfg.imageSource === 'drive' && cfg.driveUrl) {
      return driveDirectImageUrl(cfg.driveUrl)
    }
    if (cfg.imageSource === 'r2' && cfg.imageKey) {
      return await getSignedUrl(
        getBackupR2(),
        new GetObjectCommand({ Bucket: BACKUP_BUCKET, Key: cfg.imageKey }),
        { expiresIn: 3600 },
      )
    }
  } catch {
    /* ignore */
  }
  return ''
}

/** Public: the active popup config for the website + desktop. */
async function handleGetPopup(req: VercelRequest, res: VercelResponse) {
  try {
    const snap = await getDb().collection('appConfig').doc(POPUP_DOC).get()
    const d = (snap.exists ? snap.data() : {}) as Record<string, unknown>
    const imageSource = String(d.imageSource || 'none')
    let title = String(d.title || '')
    let driveUrl = String(d.driveUrl || '')
    // Forgive a Drive image link pasted into the TITLE field: if the
    // Drive source is selected, the URL field is empty, and the title is
    // clearly a Drive link, treat the title AS the image and drop it from
    // the title so the popup shows the picture, not the raw URL text.
    const looksLikeDrive = /drive\.google\.com|\/d\/[a-zA-Z0-9_-]{10,}|[?&]id=[a-zA-Z0-9_-]{10,}/.test(
      title,
    )
    if (imageSource === 'drive' && !driveUrl && looksLikeDrive) {
      driveUrl = title
      title = ''
    }
    const imageUrl = await popupImageUrl({
      imageSource,
      imageKey: String(d.imageKey || ''),
      driveUrl,
    })
    const freq = String(d.frequency || 'daily')
    const target = String(d.target || 'both')
    const size = String(d.size || 'medium')
    return res.status(200).json({
      ok: true,
      popup: {
        enabled: d.enabled === true,
        id: String(d.id || ''),
        title,
        body: String(d.body || ''),
        blocksJson: String(d.blocksJson || ''),
        bodyHtml: String(d.bodyHtml || ''),
        imageUrl,
        imageSource,
        driveUrl,
        hasImage: Boolean(imageUrl),
        frequency: ['always', 'daily', 'once'].includes(freq) ? freq : 'daily',
        target: ['web', 'desktop', 'both'].includes(target) ? target : 'both',
        size: ['small', 'medium', 'large'].includes(size) ? size : 'medium',
        linkUrl: String(d.linkUrl || ''),
      },
    })
  } catch (e) {
    return res
      .status(500)
      .json({ ok: false, error: (e as Error)?.message || 'failed' })
  }
}

/** Admin (2FA): upload a popup image to R2, return its key. */
async function handleAdminUploadPopupImage(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const content = (req.body as { content?: string })?.content
  if (typeof content !== 'string' || !content) {
    return res.status(400).json({ ok: false, error: 'קובץ ריק' })
  }
  const m = content.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/)
  const b64 = m ? m[2] : content
  let buf: Buffer
  try {
    buf = Buffer.from(b64, 'base64')
  } catch {
    return res.status(400).json({ ok: false, error: 'קובץ לא תקין' })
  }
  if (buf.length === 0) {
    return res.status(400).json({ ok: false, error: 'קובץ ריק' })
  }
  if (buf.length > 4 * 1024 * 1024) {
    return res
      .status(400)
      .json({ ok: false, error: 'התמונה גדולה מדי. מקסימום 4MB' })
  }
  const contentType = m ? m[1] : 'image/png'
  const ext = (contentType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '')
  const key = `popup/${Date.now()}.${ext}`
  await getBackupR2().send(
    new PutObjectCommand({
      Bucket: BACKUP_BUCKET,
      Key: key,
      Body: buf,
      ContentType: contentType,
    }),
  )
  return res.status(200).json({ ok: true, imageKey: key })
}

/** Admin (step-up): save the popup config. Bumps id so clients re-show. */
async function handleAdminSetPopup(req: VercelRequest, res: VercelResponse) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const b = (req.body || {}) as {
    enabled?: boolean
    title?: string
    body?: string
    blocksJson?: string
    bodyHtml?: string
    imageSource?: string
    imageKey?: string
    driveUrl?: string
    frequency?: string
    target?: string
    size?: string
    linkUrl?: string
  }
  const patch = {
    enabled: b.enabled === true,
    title: String(b.title || '').slice(0, 300),
    body: String(b.body || '').slice(0, 3000),
    // Rich content: the block source (for editing) + rendered HTML (shown).
    blocksJson: String(b.blocksJson || '').slice(0, 60000),
    bodyHtml: String(b.bodyHtml || '').slice(0, 60000),
    imageSource: ['none', 'r2', 'drive'].includes(String(b.imageSource))
      ? b.imageSource
      : 'none',
    imageKey: String(b.imageKey || '').slice(0, 200),
    driveUrl: String(b.driveUrl || '').slice(0, 1000),
    frequency: ['always', 'daily', 'once'].includes(String(b.frequency))
      ? b.frequency
      : 'daily',
    target: ['web', 'desktop', 'both'].includes(String(b.target))
      ? b.target
      : 'both',
    size: ['small', 'medium', 'large'].includes(String(b.size))
      ? b.size
      : 'medium',
    linkUrl: String(b.linkUrl || '').slice(0, 1000),
    id: `${Date.now()}`,
    updatedAt: new Date().toISOString(),
  }
  await getDb().collection('appConfig').doc(POPUP_DOC).set(patch, { merge: true })
  return res.status(200).json({ ok: true, id: patch.id })
}

interface LegalSection {
  title: string
  paragraphs: string[]
}
function cleanSections(input: unknown): LegalSection[] {
  if (!Array.isArray(input)) return []
  return input
    .map((s) => {
      const sec = (s || {}) as { title?: unknown; paragraphs?: unknown }
      return {
        title: String(sec.title || '').slice(0, 300),
        paragraphs: Array.isArray(sec.paragraphs)
          ? sec.paragraphs.map((p) => String(p || '').slice(0, 5000))
          : [],
      }
    })
    .filter((s) => s.title || s.paragraphs.length)
}

async function handleAdminSetTerms(req: VercelRequest, res: VercelResponse) {
  return setLegalDoc(req, res, 'terms')
}
async function handleAdminSetPrivacy(req: VercelRequest, res: VercelResponse) {
  return setLegalDoc(req, res, 'privacy')
}
async function handleAdminSetAccessibility(
  req: VercelRequest,
  res: VercelResponse,
) {
  return setLegalDoc(req, res, 'accessibility')
}
async function handleAdminSetPartnerTerms(
  req: VercelRequest,
  res: VercelResponse,
) {
  return setLegalDoc(req, res, 'partnerTerms')
}
async function setLegalDoc(
  req: VercelRequest,
  res: VercelResponse,
  doc: 'terms' | 'privacy' | 'accessibility' | 'partnerTerms',
) {
  // Publishing legal docs bumps the version → forces EVERY user to
  // re-accept on next login. Step-up required.
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as {
    version?: number
    sections?: unknown
    lastUpdated?: unknown
  }
  const sections = cleanSections(body.sections)
  if (!sections.length) {
    return res.status(400).json({ ok: false, error: 'אין תוכן' })
  }
  const version = Math.max(0, Math.floor(Number(body.version) || 0))
  const payload: Record<string, unknown> = {
    version,
    sections,
    // machine timestamp for our own auditing
    updatedAt: new Date().toISOString(),
  }
  // `lastUpdated` is the HUMAN-READABLE date shown to end users in the
  // legal modal (e.g. "20 במאי 2026"). Persist it verbatim when the
  // admin provided one — never clobber it with a raw ISO string.
  if (typeof body.lastUpdated === 'string' && body.lastUpdated.trim()) {
    payload.lastUpdated = body.lastUpdated.trim()
  }
  await getDb().collection('appConfig').doc(doc).set(payload, { merge: true })
  return res.status(200).json({ ok: true })
}

/* ── Contact form (public) ───────────────────────────────────────
 *  A website visitor submits name + email + message. Stored in the
 *  SAME `feedback` collection the desktop bug/feature reports use, with
 *  kind:'contact' + source:'website', so it surfaces in the admin
 *  "פניות" tab alongside everything else. Light per-instance IP throttle
 *  + strict validation keeps spam down without blocking real people. */
const contactMisses = new Map<string, { n: number; at: number }>()
function contactThrottled(ip: string): boolean {
  const m = contactMisses.get(ip)
  if (!m) return false
  if (Date.now() - m.at > 60 * 60_000) {
    contactMisses.delete(ip)
    return false
  }
  return m.n >= 8
}
function contactRegister(ip: string): void {
  const m = contactMisses.get(ip)
  if (m && Date.now() - m.at <= 60 * 60_000) m.n += 1
  else contactMisses.set(ip, { n: 1, at: Date.now() })
}

async function handleSubmitContact(req: VercelRequest, res: VercelResponse) {
  const b = (req.body || {}) as {
    name?: string
    email?: string
    message?: string
    subject?: string
    hp?: string // honeypot — real users leave it empty
  }
  // Bots love to fill hidden fields. Pretend success, save nothing.
  if (b.hp && String(b.hp).trim()) {
    return res.status(200).json({ ok: true })
  }
  const ip = String(req.headers['x-forwarded-for'] || '')
    .split(',')[0]
    .trim()
  if (contactThrottled(ip)) {
    return res
      .status(429)
      .json({ ok: false, error: 'יותר מדי פניות. נסו שוב מאוחר יותר' })
  }
  const name = String(b.name || '').trim().slice(0, 120)
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200)
  const subject = String(b.subject || '').trim().slice(0, 200)
  const message = String(b.message || '').trim().slice(0, 5000)
  if (!name || name.length < 2) {
    return res.status(400).json({ ok: false, error: 'נא למלא שם' })
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'כתובת מייל לא תקינה' })
  }
  if (!message || message.length < 5) {
    return res.status(400).json({ ok: false, error: 'נא לכתוב את הפנייה' })
  }
  contactRegister(ip)
  try {
    const ref = await getDb()
      .collection('feedback')
      .add({
        kind: 'contact',
        source: 'website',
        subject: subject || null,
        message,
        userName: name,
        userEmail: email,
        resolved: false,
        createdAt: new Date().toISOString(),
      })
    // Ping the operator so a website inquiry isn't missed.
    await sendTelegramAlert(
      `📨 פנייה חדשה מהאתר\nמאת: ${name} (${email})\n${subject ? subject + '\n' : ''}${message.slice(0, 300)}`,
    ).catch(() => {})
    return res.status(200).json({ ok: true, id: ref.id })
  } catch (err) {
    console.error('[submit-contact] save failed:', err)
    return res.status(500).json({ ok: false, error: 'שמירת הפנייה נכשלה' })
  }
}

/* Admin replies to an inquiry → emails the customer from the system
 *  address, appends the reply to the doc, and marks it handled. */
async function handleAdminReplyFeedback(
  req: VercelRequest,
  res: VercelResponse,
) {
  const adminEmail = await verifyAdminStepUp(req)
  if (!adminEmail) return res.status(403).json({ ok: false, error: 'forbidden' })
  const b = (req.body || {}) as { id?: string; reply?: string }
  const id = String(b.id || '').trim()
  const reply = String(b.reply || '').trim().slice(0, 8000)
  if (!id) return res.status(400).json({ ok: false, error: 'id' })
  if (reply.length < 2) return res.status(400).json({ ok: false, error: 'התשובה ריקה' })
  const ref = getDb().collection('feedback').doc(id)
  const snap = await ref.get()
  if (!snap.exists) return res.status(404).json({ ok: false, error: 'הפנייה לא נמצאה' })
  const fb = snap.data() as {
    userEmail?: string
    userName?: string
    subject?: string
    message?: string
  }
  const to = String(fb.userEmail || '').trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return res
      .status(400)
      .json({ ok: false, error: 'לפנייה אין כתובת מייל תקינה להשיב אליה' })
  }
  try {
    await sendContactReplyEmail({
      to,
      name: fb.userName || '',
      originalSubject: fb.subject || '',
      originalMessage: fb.message || '',
      reply,
    })
  } catch (err) {
    console.error('[admin-reply-feedback] email failed:', err)
    return res.status(502).json({ ok: false, error: 'שליחת המייל נכשלה' })
  }
  const entry = { reply, at: new Date().toISOString(), by: adminEmail }
  await ref.set(
    {
      resolved: true,
      replies: FieldValue.arrayUnion(entry),
      lastRepliedAt: entry.at,
    },
    { merge: true },
  )
  return res.status(200).json({ ok: true })
}

async function sendContactReplyEmail(args: {
  to: string
  name: string
  originalSubject: string
  originalMessage: string
  reply: string
}): Promise<void> {
  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) throw new Error('GMAIL credentials not set')
  const transporter = makeCountedTransport({
    service: 'gmail',
    auth: { user, pass: pass.replace(/\s+/g, '') },
  })
  const esc = (t: string) =>
    t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const replyHtml = esc(args.reply).replace(/\n/g, '<br>')
  const origHtml = esc(args.originalMessage).replace(/\n/g, '<br>')
  const html = renderEmail({
    heading: 'תשובה לפנייה שלך',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 16px;color:#C9BFA8;">
        ${args.name ? esc(args.name) + ', ' : ''}תודה שפנית אלינו. הנה התשובה שלנו:
      </p>
      <div style="background:#16110D;border-right:3px solid #D4A574;border-radius:8px;padding:16px 18px;margin:0 0 24px;font-size:14px;line-height:1.8;color:#F5EFE6;">
        ${replyHtml}
      </div>
      ${
        args.originalMessage
          ? `<div style="font-size:12px;color:#8B8170;border-top:1px solid rgba(139,129,112,0.25);padding-top:14px;">
               <div style="margin-bottom:6px;">הפנייה המקורית שלך${args.originalSubject ? ': ' + esc(args.originalSubject) : ''}:</div>
               <div style="color:#9A8F7A;line-height:1.7;">${origHtml}</div>
             </div>`
          : ''
      }
      <p style="margin:24px 0 0;font-size:12px;color:#8B8170;">
        אפשר להשיב ישירות למייל הזה אם יש עוד שאלה.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: args.to,
    replyTo: user,
    subject: `תשובה לפנייתך · פריימליין${args.originalSubject ? ' · ' + args.originalSubject : ''}`,
    html,
  })
}

async function handleAdminListFeedback(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdmin2FA(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const snap = await getDb()
    .collection('feedback')
    .orderBy('createdAt', 'desc')
    .limit(1000)
    .get()
  const items = snap.docs.map((d) => ({
    ...(d.data() as Record<string, unknown>),
    id: d.id,
  }))
  return res.status(200).json({ ok: true, items })
}

async function handleAdminSetFeedbackResolved(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { id?: string; resolved?: boolean }
  const id = String(body.id || '').trim()
  if (!id) return res.status(400).json({ ok: false, error: 'id' })
  await getDb()
    .collection('feedback')
    .doc(id)
    .update({ resolved: body.resolved === true })
  return res.status(200).json({ ok: true })
}

async function handleAdminDeleteFeedback(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const body = (req.body || {}) as { id?: string }
  const id = String(body.id || '').trim()
  if (!id) return res.status(400).json({ ok: false, error: 'id' })
  await getDb().collection('feedback').doc(id).delete()
  return res.status(200).json({ ok: true })
}

async function handleAdmin2faRequest(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as { idToken?: string; gateKey?: string }
  if (!(await isAdminGateOpen(body.gateKey))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const email = await verifyAdminEmail(body.idToken || '')
  if (!email) return res.status(403).json({ ok: false, error: 'admin only' })

  // No rate limit here: this is the single, already-authenticated
  // operator (admin password + secret gate key). Locking them out of
  // their own login over a request cap is unacceptable; the email
  // code's TTL + single-use is the abuse control. A 60s resend timer
  // in the UI keeps casual re-sends sane.

  const code = String(Math.floor(100000 + Math.random() * 900000))
  const ttlSecs = 10 * 60
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  await getDb()
    .collection('adminLoginCodes')
    .doc(sanitizeEmailKey(email))
    .set({
      email,
      codeHash: hashCode(code, salt),
      expiresAt: Date.now() + ttlSecs * 1000,
      attempts: 0,
      createdAt: Date.now(),
    })

  const user = process.env.GMAIL_USER
  const pass = process.env.GMAIL_APP_PASSWORD
  if (!user || !pass) {
    return res
      .status(500)
      .json({ ok: false, error: 'שירות שליחת המייל לא מוגדר.' })
  }
  const transporter = makeCountedTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user, pass },
  })
  const html = renderEmail({
    heading: 'קוד כניסה לפאנל הניהול',
    contentHtml: `
      <p style="font-size:14px;line-height:1.7;margin:0 0 24px;color:#C9BFA8;">
        מישהו מנסה להיכנס לפאנל הניהול. הזן את הקוד הזה כדי לאשר את הכניסה:
      </p>
      <div style="text-align:center;background:#16110D;border:1px solid rgba(212,165,116,0.45);border-radius:8px;padding:20px;margin:0 0 24px;">
        <div style="font-size:36px;letter-spacing:8px;font-weight:700;font-family:ui-monospace,monospace;color:#D4A574;">${code}</div>
      </div>
      <p style="font-size:12px;line-height:1.7;margin:0 0 12px;color:#8B8170;">
        הקוד תקף ל-10 דקות. אם זה לא אתה, מישהו יודע את הסיסמה שלך; החלף אותה מיד.
      </p>
    `,
  })
  await transporter.sendMail({
    from: `"פריימליין" <${user}>`,
    to: email,
    subject: `קוד כניסה לאדמין: ${code} · פריימליין`,
    html,
    text: `קוד הכניסה לפאנל הניהול: ${code}\nתקף ל-10 דקות.`,
  })

  return res.status(200).json({ ok: true })
}

async function handleAdmin2faVerify(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as {
    idToken?: string
    code?: string
    gateKey?: string
  }
  if (!(await isAdminGateOpen(body.gateKey))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const email = await verifyAdminEmail(body.idToken || '')
  if (!email) return res.status(403).json({ ok: false, error: 'admin only' })
  const code = (body.code || '').trim()
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ ok: false, error: 'קוד לא תקין' })
  }

  const db = getDb()
  const ref = db.collection('adminLoginCodes').doc(sanitizeEmailKey(email))
  const snap = await ref.get()
  if (!snap.exists) {
    return res.status(400).json({ ok: false, error: 'לא נמצא קוד. בקש קוד חדש.' })
  }
  const data = snap.data() as {
    codeHash: string
    expiresAt: number
    attempts: number
  }
  if (Date.now() > data.expiresAt) {
    await ref.delete().catch(() => undefined)
    return res.status(400).json({ ok: false, error: 'הקוד פג תוקף. בקש קוד חדש.' })
  }
  if ((data.attempts || 0) >= 6) {
    await ref.delete().catch(() => undefined)
    return res
      .status(429)
      .json({ ok: false, error: 'יותר מדי ניסיונות. בקש קוד חדש.' })
  }
  const salt = process.env.RENEW_TOKEN_SECRET || 'unset'
  if (hashCode(code, salt) !== data.codeHash) {
    await ref.update({ attempts: (data.attempts || 0) + 1 }).catch(() => undefined)
    return res.status(400).json({ ok: false, error: 'קוד שגוי.' })
  }

  // Success — burn the code, mint the 12h admin token.
  await ref.delete().catch(() => undefined)
  return res.status(200).json({ ok: true, adminToken: signAdminToken(email) })
}

/* ──────────────────────────────────────────────────────────────
 *  Passkeys (WebAuthn) — biometric second factor for the admin.
 *
 *  Replaces the email code on every login: register a passkey once
 *  per device (Touch ID on Mac, Face ID on iPhone, Windows Hello),
 *  then unlock with a fingerprint/face instead of typing a mailed
 *  code. A successful assertion mints the SAME 12h adminToken the
 *  email code does, so every downstream gate (verifyAdmin2FA) is
 *  unchanged. The email code stays as a fallback for registering a
 *  new device / recovery.
 *
 *  Storage:
 *    adminCredentials/{credId}      { email, publicKey(b64url),
 *                                     counter, transports[], deviceName, createdAt }
 *    adminWebauthnChallenges/{emailKey} { challenge, kind, exp }  (temp)
 * ────────────────────────────────────────────────────────────── */

const WEBAUTHN_RP_ID = process.env.WEBAUTHN_RP_ID || 'dmplus.net'
const WEBAUTHN_RP_NAME = 'פריימליין'
// The passkeys were made on dmplus.net and stay bound to it. The panel lives on
// framelineapp.com: browsers let that origin use them because
// dmplus.net/.well-known/webauthn (public/.well-known) names it — WebAuthn
// "related origins". dmplus.net/admin keeps working for browsers without it.
const WEBAUTHN_ORIGINS = [
  'https://www.framelineapp.com',
  'https://dmplus.net',
  'https://www.dmplus.net',
]

interface AdminCredentialDoc {
  email: string
  publicKey: string // base64url
  counter: number
  transports?: string[]
  deviceName?: string
  createdAt: number
}

async function listAdminCredentials(
  email: string,
): Promise<Array<{ id: string } & AdminCredentialDoc>> {
  const snap = await getDb()
    .collection('adminCredentials')
    .where('email', '==', email.toLowerCase())
    .get()
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as AdminCredentialDoc) }))
}

async function saveWebauthnChallenge(
  email: string,
  challenge: string,
  kind: 'reg' | 'auth' | 'stepup',
) {
  await getDb()
    .collection('adminWebauthnChallenges')
    .doc(sanitizeEmailKey(email))
    .set({ challenge, kind, exp: Date.now() + 5 * 60 * 1000 })
}

async function takeWebauthnChallenge(
  email: string,
  kind: 'reg' | 'auth' | 'stepup',
): Promise<string | null> {
  const ref = getDb()
    .collection('adminWebauthnChallenges')
    .doc(sanitizeEmailKey(email))
  const snap = await ref.get()
  if (!snap.exists) return null
  const d = snap.data() as { challenge?: string; kind?: string; exp?: number }
  await ref.delete().catch(() => undefined)
  if (d.kind !== kind) return null
  if (!d.exp || d.exp < Date.now()) return null
  return d.challenge || null
}

/** Registration step 1 — options.
 *
 *  Bootstrap (FIRST passkey, when none exist): gated by full 2FA only —
 *  otherwise you could never enroll the first one.
 *
 *  Adding an ADDITIONAL passkey (≥1 already exists): ALSO requires a
 *  fresh step-up token. This closes the hole where a stolen 12h
 *  adminToken could enroll an attacker's own device and thereby mint
 *  step-up tokens — i.e. adding a credential is itself treated as a
 *  sensitive mutation once the account is past bootstrap. */
async function handleAdminPasskeyRegOptions(
  req: VercelRequest,
  res: VercelResponse,
) {
  const email = await verifyAdmin2FA(req)
  if (!email) return res.status(403).json({ ok: false, error: 'forbidden' })
  const existing = await listAdminCredentials(email)
  if (existing.length > 0 && !hasFreshStepUp(req, email)) {
    return res.status(403).json({
      ok: false,
      error: 'נדרש אימות ביומטרי כדי להוסיף Passkey נוסף',
      code: 'stepup-required',
    })
  }
  const options = await generateRegistrationOptions({
    rpName: WEBAUTHN_RP_NAME,
    rpID: WEBAUTHN_RP_ID,
    userID: new TextEncoder().encode(email),
    userName: email,
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({ id: c.id })),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
  })
  await saveWebauthnChallenge(email, options.challenge, 'reg')
  return res.status(200).json({ ok: true, options })
}

/** Registration step 2 — verify + store the new credential. Same
 *  bootstrap-vs-additional step-up rule as step 1 (re-checked here so
 *  the actual write is never reachable with a bare adminToken). */
async function handleAdminPasskeyRegVerify(
  req: VercelRequest,
  res: VercelResponse,
) {
  const email = await verifyAdmin2FA(req)
  if (!email) return res.status(403).json({ ok: false, error: 'forbidden' })
  const existing = await listAdminCredentials(email)
  if (existing.length > 0 && !hasFreshStepUp(req, email)) {
    return res.status(403).json({
      ok: false,
      error: 'נדרש אימות ביומטרי כדי להוסיף Passkey נוסף',
      code: 'stepup-required',
    })
  }
  const body = (req.body || {}) as { response?: unknown; deviceName?: string }
  const expectedChallenge = await takeWebauthnChallenge(email, 'reg')
  if (!expectedChallenge) {
    return res.status(400).json({ ok: false, error: 'אין אתגר תקף' })
  }
  let verification
  try {
    verification = await verifyRegistrationResponse({
      response: body.response as never,
      expectedChallenge,
      expectedOrigin: WEBAUTHN_ORIGINS,
      expectedRPID: WEBAUTHN_RP_ID,
    })
  } catch (err) {
    return res
      .status(400)
      .json({ ok: false, error: (err as Error).message || 'אימות נכשל' })
  }
  if (!verification.verified || !verification.registrationInfo) {
    return res.status(400).json({ ok: false, error: 'רישום נכשל' })
  }
  const cred = verification.registrationInfo.credential
  const doc: AdminCredentialDoc = {
    email: email.toLowerCase(),
    publicKey: Buffer.from(cred.publicKey).toString('base64url'),
    counter: cred.counter,
    transports: cred.transports || [],
    deviceName: (body.deviceName || '').toString().slice(0, 60) || 'מכשיר',
    createdAt: Date.now(),
  }
  await getDb().collection('adminCredentials').doc(cred.id).set(doc)
  return res.status(200).json({ ok: true })
}

/** Login step 1 — options. Gated only by gate-key + Firebase admin
 *  password (NO adminToken — that's what we're trying to obtain). */
async function handleAdminPasskeyAuthOptions(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = (req.body || {}) as { idToken?: string; gateKey?: string }
  if (!(await isAdminGateOpen(body.gateKey))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const email = await verifyAdminEmail(body.idToken || '')
  if (!email) return res.status(403).json({ ok: false, error: 'admin only' })
  const creds = await listAdminCredentials(email)
  if (creds.length === 0) {
    return res.status(200).json({ ok: true, hasPasskeys: false })
  }
  const options = await generateAuthenticationOptions({
    rpID: WEBAUTHN_RP_ID,
    allowCredentials: creds.map((c) => ({
      id: c.id,
      transports: c.transports as never,
    })),
    userVerification: 'preferred',
  })
  await saveWebauthnChallenge(email, options.challenge, 'auth')
  return res.status(200).json({ ok: true, hasPasskeys: true, options })
}

/** Login step 2 — verify assertion → mint the 12h admin token. */
async function handleAdminPasskeyAuthVerify(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = (req.body || {}) as {
    idToken?: string
    gateKey?: string
    response?: { id?: string }
  }
  if (!(await isAdminGateOpen(body.gateKey))) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const email = await verifyAdminEmail(body.idToken || '')
  if (!email) return res.status(403).json({ ok: false, error: 'admin only' })
  const credId = body.response?.id || ''
  if (!credId) return res.status(400).json({ ok: false, error: 'חסר מזהה' })
  const ref = getDb().collection('adminCredentials').doc(credId)
  const snap = await ref.get()
  if (!snap.exists) {
    return res.status(400).json({ ok: false, error: 'מפתח לא מוכר' })
  }
  const credDoc = snap.data() as AdminCredentialDoc
  if (credDoc.email.toLowerCase() !== email.toLowerCase()) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const expectedChallenge = await takeWebauthnChallenge(email, 'auth')
  if (!expectedChallenge) {
    return res.status(400).json({ ok: false, error: 'אין אתגר תקף' })
  }
  let verification
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response as never,
      expectedChallenge,
      expectedOrigin: WEBAUTHN_ORIGINS,
      expectedRPID: WEBAUTHN_RP_ID,
      credential: {
        id: credId,
        publicKey: new Uint8Array(Buffer.from(credDoc.publicKey, 'base64url')),
        counter: credDoc.counter,
        transports: credDoc.transports as never,
      },
    })
  } catch (err) {
    return res
      .status(400)
      .json({ ok: false, error: (err as Error).message || 'אימות נכשל' })
  }
  if (!verification.verified) {
    return res.status(400).json({ ok: false, error: 'האימות נכשל' })
  }
  await ref
    .update({ counter: verification.authenticationInfo.newCounter })
    .catch(() => undefined)
  return res.status(200).json({ ok: true, adminToken: signAdminToken(email) })
}

/** List the admin's registered passkeys (for the management UI). */
async function handleAdminPasskeyList(req: VercelRequest, res: VercelResponse) {
  const email = await verifyAdmin2FA(req)
  if (!email) return res.status(403).json({ ok: false, error: 'forbidden' })
  const creds = await listAdminCredentials(email)
  return res.status(200).json({
    ok: true,
    passkeys: creds.map((c) => ({
      id: c.id,
      deviceName: c.deviceName || 'מכשיר',
      createdAt: c.createdAt,
    })),
  })
}

/** Remove a registered passkey (only if it belongs to the caller). */
async function handleAdminPasskeyDelete(
  req: VercelRequest,
  res: VercelResponse,
) {
  const email = await verifyAdminStepUp(req)
  if (!email) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as { id?: string }
  const id = (body.id || '').trim()
  if (!id) return res.status(400).json({ ok: false, error: 'missing id' })
  const ref = getDb().collection('adminCredentials').doc(id)
  const snap = await ref.get()
  if (snap.exists) {
    const d = snap.data() as AdminCredentialDoc
    if (d.email.toLowerCase() !== email.toLowerCase()) {
      return res.status(403).json({ ok: false, error: 'forbidden' })
    }
    await ref.delete().catch(() => undefined)
  }
  return res.status(200).json({ ok: true })
}

/* ── Step-up (per-action re-verification) endpoints ──────────────
 *  Both require the full 2FA gate first (you must already be logged
 *  in). They drive a FRESH passkey assertion whose only product is a
 *  2-minute step-up token, which the mutation endpoints then demand.
 */

/** Step-up step 1 — issue a fresh authentication challenge for the
 *  admin's registered passkeys. Returns {hasPasskeys:false} if none
 *  are registered (the client then tells the operator to add one). */
async function handleAdminStepUpOptions(
  req: VercelRequest,
  res: VercelResponse,
) {
  const email = await verifyAdmin2FA(req)
  if (!email) return res.status(403).json({ ok: false, error: 'forbidden' })
  const creds = await listAdminCredentials(email)
  if (creds.length === 0) {
    return res.status(200).json({ ok: true, hasPasskeys: false })
  }
  const options = await generateAuthenticationOptions({
    rpID: WEBAUTHN_RP_ID,
    allowCredentials: creds.map((c) => ({
      id: c.id,
      transports: c.transports as never,
    })),
    // Require user verification (biometric / PIN), not just presence —
    // this is the whole point of step-up.
    userVerification: 'required',
  })
  await saveWebauthnChallenge(email, options.challenge, 'stepup')
  return res.status(200).json({ ok: true, hasPasskeys: true, options })
}

/** Step-up step 2 — verify the assertion → mint a 2-min step-up
 *  token. The token is what unlocks mutations for the next 2 min. */
async function handleAdminStepUpVerify(
  req: VercelRequest,
  res: VercelResponse,
) {
  const email = await verifyAdmin2FA(req)
  if (!email) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as { response?: { id?: string } }
  const credId = body.response?.id || ''
  if (!credId) return res.status(400).json({ ok: false, error: 'חסר מזהה' })
  const ref = getDb().collection('adminCredentials').doc(credId)
  const snap = await ref.get()
  if (!snap.exists) {
    return res.status(400).json({ ok: false, error: 'מפתח לא מוכר' })
  }
  const credDoc = snap.data() as AdminCredentialDoc
  if (credDoc.email.toLowerCase() !== email.toLowerCase()) {
    return res.status(403).json({ ok: false, error: 'forbidden' })
  }
  const expectedChallenge = await takeWebauthnChallenge(email, 'stepup')
  if (!expectedChallenge) {
    return res.status(400).json({ ok: false, error: 'אין אתגר תקף' })
  }
  let verification
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response as never,
      expectedChallenge,
      expectedOrigin: WEBAUTHN_ORIGINS,
      expectedRPID: WEBAUTHN_RP_ID,
      // Enforce that the authenticator actually verified the user.
      requireUserVerification: true,
      credential: {
        id: credId,
        publicKey: new Uint8Array(Buffer.from(credDoc.publicKey, 'base64url')),
        counter: credDoc.counter,
        transports: credDoc.transports as never,
      },
    })
  } catch (err) {
    return res
      .status(400)
      .json({ ok: false, error: (err as Error).message || 'אימות נכשל' })
  }
  if (!verification.verified) {
    return res.status(400).json({ ok: false, error: 'האימות נכשל' })
  }
  await ref
    .update({ counter: verification.authenticationInfo.newCounter })
    .catch(() => undefined)
  return res.status(200).json({
    ok: true,
    stepUpToken: signStepUpToken(email),
    expiresInSeconds: ADMIN_STEPUP_TTL_SECONDS,
  })
}

/** Latin slug from a partner name (non-latin → empty → random base). */
function slugifyRefCode(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
}

async function handleAdminCreateReferral(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as {
    idToken?: string
    name?: string
    code?: string
    loginEmail?: string
  }
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const name = (body.name || '').trim().slice(0, 80)
  if (!name) return res.status(400).json({ ok: false, error: 'יש להזין שם' })
  const loginEmail = (body.loginEmail || '').trim().toLowerCase()
  if (loginEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginEmail)) {
    return res.status(400).json({ ok: false, error: 'מייל כניסה לא תקין' })
  }

  const db = getDb()
  // Explicit code (admin-chosen) takes precedence; otherwise derive a
  // slug from the name. The code is what appears in the share link.
  const requestedCode = slugifyRefCode(body.code || '')
  let code: string
  if (requestedCode) {
    if (requestedCode.length < 2) {
      return res
        .status(400)
        .json({ ok: false, error: 'הקוד חייב להכיל לפחות 2 תווים (אותיות/ספרות)' })
    }
    const taken = (await db.collection('referralPartners').doc(requestedCode).get())
      .exists
    if (taken) {
      return res
        .status(409)
        .json({ ok: false, error: 'הקוד הזה כבר תפוס. בחרו קוד אחר' })
    }
    code = requestedCode
  } else {
    const base =
      slugifyRefCode(name) || `ref-${crypto.randomBytes(3).toString('hex')}`
    code = base
    for (let i = 0; i < 5; i++) {
      const exists = (await db.collection('referralPartners').doc(code).get())
        .exists
      if (!exists) break
      code = `${base}-${crypto.randomBytes(2).toString('hex')}`
    }
  }
  const doc: ReferralPartnerDoc & {
    loginEmail?: string
    passwordHash?: string
  } = {
    name,
    code,
    createdAt: new Date().toISOString(),
    createdBy: admin,
    signups: 0,
  }
  // When a login email is given, AUTO-GENERATE a temporary password and
  // email it — the admin never types one. The partner is forced to
  // replace it + accept the terms on first login.
  let tempPassword = ''
  if (loginEmail) {
    tempPassword = generatePartnerTempPassword()
    doc.loginEmail = loginEmail
    doc.passwordHash = hashPartnerPassword(tempPassword)
    doc.mustChangePassword = true
    doc.termsAcceptedAt = null
    doc.credEpoch = Date.now()
  }
  const commission = parseCommission(
    req.body as { commissionType?: unknown; commissionValue?: unknown; commissionCurrency?: unknown },
  )
  const createFirstOnly =
    (req.body as { commissionFirstOnly?: unknown }).commissionFirstOnly === true
  if (commission) {
    doc.commissionType = commission.commissionType
    doc.commissionValue = commission.commissionValue
    doc.commissionCurrency = commission.commissionCurrency
    doc.commissionFirstOnly = createFirstOnly
  }
  await db.collection('referralPartners').doc(code).set(doc)

  // Welcome email with the generated temp password + dashboard link.
  let emailSent = false
  if (loginEmail) {
    const commissionLabel = commission
      ? commissionLabelHe(
          commission.commissionType,
          commission.commissionValue,
          commission.commissionCurrency,
          createFirstOnly,
        )
      : 'ההסכם ייקבע בהמשך'
    try {
      await sendPartnerWelcomeEmail({
        to: loginEmail,
        name,
        code,
        password: tempPassword,
        commissionLabel,
      })
      emailSent = true
    } catch (e) {
      console.warn('[partner] welcome email failed (ignored):', e)
    }
  }
  return res.status(200).json({
    ok: true,
    code,
    name,
    link: `${REFERRAL_LINK_BASE}/?ref=${encodeURIComponent(code)}`,
    // Returned once so the admin can copy it if the email fails. The
    // hash is what's stored; this plaintext is not persisted.
    tempPassword: tempPassword || undefined,
    emailSent,
  })
}

async function handleAdminListReferrals(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string }
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const db = getDb()
  const snap = await db
    .collection('referralPartners')
    .orderBy('createdAt', 'desc')
    .get()
  const partners = snap.docs.map((d) => {
    const data = d.data() as ReferralPartnerDoc
    return {
      code: data.code,
      name: data.name,
      signups: typeof data.signups === 'number' ? data.signups : 0,
      createdAt: data.createdAt,
      link: `${REFERRAL_LINK_BASE}/?ref=${encodeURIComponent(data.code)}`,
    }
  })
  return res.status(200).json({ ok: true, partners })
}

/** Admin → receipts log. Returns the most recent SUMIT receipts that
 *  were issued for payments (newest first). Best-effort: an empty or
 *  missing collection simply returns []. */
async function handleAdminListReceipts(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string }
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  try {
    const snap = await getDb()
      .collection('receipts')
      .orderBy('at', 'desc')
      .limit(100)
      .get()
    const receipts = snap.docs.map((d) => {
      const data = d.data() as {
        at?: string
        email?: string
        amount?: number
        currency?: string
        description?: string
        documentNumber?: string | number | null
        url?: string
        draft?: boolean
        subscriptionId?: string | null
        test?: boolean
        kind?: string
        provider?: string
        state?: string
        error?: string | null
      }
      return {
        at: data.at || '',
        email: data.email || '',
        amount: typeof data.amount === 'number' ? data.amount : null,
        currency: data.currency || 'ILS',
        description: data.description || '',
        documentNumber: data.documentNumber ?? null,
        url: data.url || '',
        draft: Boolean(data.draft),
        subscriptionId: data.subscriptionId || null,
        test: Boolean(data.test),
        kind: data.kind === 'credit' ? 'credit' : 'receipt',
        provider: data.test ? null : data.provider || providerOf(data),
        state: data.state || 'issued',
        error: data.error || null,
      }
    })
    return res.status(200).json({ ok: true, receipts })
  } catch (err) {
    console.warn('[sumit] list receipts failed:', err)
    return res.status(200).json({ ok: true, receipts: [] })
  }
}

/* ──────────────────────────────────────────────────────────────
 *  Receipts settings + casual-transaction (עסקת אקראי) report.
 *
 *  receiptsEnabled is the master switch for the SUMIT pipeline. When
 *  OFF (default) the operator runs on the "עסקת אקראי" model: nothing
 *  is sent to SUMIT, and the monthly report below gives the numbers to
 *  report to מע"מ by hand. The report is built from each key's
 *  billingHistory — the canonical charge log, written on every charge
 *  regardless of SUMIT — so it's complete even when SUMIT is off.
 * ────────────────────────────────────────────────────────────── */

/** Reporter ("עוסק") identity for the עסקת-אקראי report (form 8356).
 *  These are the exact fields the form asks for about the seller/
 *  service-provider. Stored in the admin-only adminConfig/global —
 *  NOT appConfig (which clients can read) — because the ID number and
 *  home address are personal data that must never leak to the app. */
interface CasualBusiness {
  firstName?: string
  lastName?: string
  idNumber?: string
  city?: string
  street?: string
  houseNumber?: string
  zip?: string
  phone?: string
  /** One-time signature as a PNG data URL, stamped onto every PDF. */
  signature?: string
}

/** Read the reporter identity from adminConfig/global.casualBusiness. */
async function readCasualBusiness(): Promise<CasualBusiness> {
  const snap = await getDb().collection('adminConfig').doc('global').get()
  const d = (snap.exists ? snap.data() : {}) as {
    casualBusiness?: CasualBusiness
  }
  return d.casualBusiness && typeof d.casualBusiness === 'object'
    ? d.casualBusiness
    : {}
}

async function handleAdminGetReceiptsSettings(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const snap = await getDb().collection('appConfig').doc('global').get()
  const d = (snap.exists ? snap.data() : {}) as {
    receiptsEnabled?: boolean
    vatRate?: number
    vatAuto?: boolean
  }
  const vatAuto = d.vatAuto !== false
  return res.status(200).json({
    ok: true,
    receiptsEnabled: d.receiptsEnabled === true,
    vatAuto,
    // The effective rate the system will actually use right now.
    vatRate: vatAuto
      ? CURRENT_IL_VAT_PERCENT
      : typeof d.vatRate === 'number' && d.vatRate > 0 && d.vatRate < 100
        ? d.vatRate
        : CURRENT_IL_VAT_PERCENT,
    currentIlVat: CURRENT_IL_VAT_PERCENT,
    sumitConfigured: sumitConfigured(),
    // Reporter identity for the 8356 PDF (admin-only data).
    business: await readCasualBusiness(),
  })
}

async function handleAdminSetReceiptsSettings(
  req: VercelRequest,
  res: VercelResponse,
) {
  // Sensitive: this controls whether customer data flows to a third
  // party (SUMIT), so require step-up just like the other money/config
  // toggles.
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as {
    receiptsEnabled?: boolean
    vatRate?: number
    vatAuto?: boolean
    business?: Record<string, unknown>
  }
  const patch: Record<string, unknown> = {}
  if (typeof body.receiptsEnabled === 'boolean')
    patch.receiptsEnabled = body.receiptsEnabled
  if (typeof body.vatAuto === 'boolean') patch.vatAuto = body.vatAuto
  if (
    typeof body.vatRate === 'number' &&
    body.vatRate > 0 &&
    body.vatRate < 100
  )
    patch.vatRate = Math.round(body.vatRate * 100) / 100

  // Reporter identity → admin-only adminConfig/global.casualBusiness.
  // Kept out of appConfig so the ID number + home address never reach
  // any client. Each field is trimmed and length-capped defensively.
  let businessPatched = false
  if (body.business && typeof body.business === 'object') {
    const b = body.business
    const str = (v: unknown, max = 120) =>
      typeof v === 'string' ? v.trim().slice(0, max) : ''
    const business: CasualBusiness = {
      firstName: str(b.firstName, 60),
      lastName: str(b.lastName, 60),
      idNumber: str(b.idNumber, 20),
      city: str(b.city, 60),
      street: str(b.street, 80),
      houseNumber: str(b.houseNumber, 12),
      zip: str(b.zip, 12),
      phone: str(b.phone, 25),
      // Signature is a PNG data URL — allow it to be long, but only if
      // it's an image data URL, and cap at ~400KB so the doc stays well
      // under Firestore's 1MB limit.
      signature:
        typeof b.signature === 'string' &&
        b.signature.startsWith('data:image/') &&
        b.signature.length <= 400_000
          ? b.signature
          : '',
    }
    await getDb()
      .collection('adminConfig')
      .doc('global')
      .set({ casualBusiness: business }, { merge: true })
    businessPatched = true
  }

  if (Object.keys(patch).length === 0 && !businessPatched)
    return res.status(400).json({ ok: false, error: 'nothing to update' })
  if (Object.keys(patch).length > 0)
    await getDb()
      .collection('appConfig')
      .doc('global')
      .set(patch, { merge: true })
  return res.status(200).json({ ok: true, ...patch })
}

async function handleAdminCasualReport(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const body = (req.body || {}) as { year?: number; month?: number }
  const now = new Date()
  const year = Number.isInteger(body.year) ? (body.year as number) : now.getUTCFullYear()
  // month is 1-12 from the client; default to the current month.
  const month = Number.isInteger(body.month)
    ? Math.min(12, Math.max(1, body.month as number))
    : now.getUTCMonth() + 1
  // Calendar-month window. We use UTC boundaries for a stable cut; for
  // a draft the operator reviews before filing this is plenty precise.
  const start = Date.UTC(year, month - 1, 1)
  const end = Date.UTC(year, month, 1)
  const vatPercent = await casualVatRatePercent()
  const frac = vatPercent / 100
  const round2 = (n: number) => Math.round(n * 100) / 100
  const db = getDb()

  type Raw = {
    eventId: string
    at: string
    email: string
    name: string
    currency: string
    gross: number
    refunded: number
    provider: Provider
    reported: boolean
  }
  // De-dupe by eventId: a charge can appear both in the durable ledger
  // AND in a live key's billingHistory (same id). The ledger wins
  // because it also carries the customer name and survives key
  // deletion.
  const byId = new Map<string, Raw>()
  const fullyRefunded = new Set<string>()

  // 1) Durable ledger — the source of truth. A single-field range
  //    query needs no composite index.
  const ledgerSnap = await db
    .collection('casualLedger')
    .where('at', '>=', new Date(start).toISOString())
    .where('at', '<', new Date(end).toISOString())
    .get()
  for (const doc of ledgerSnap.docs) {
    const d = doc.data() as {
      eventId?: string
      at?: string
      email?: string
      name?: string
      amount?: number
      currency?: string
      reported?: boolean
      refundedAmount?: number
      subscriptionId?: string
      saleId?: string
    }
    // A refund reduces the charge it refunds (see recordCasualRefund).
    const refunded = typeof d.refundedAmount === 'number' && d.refundedAmount > 0 ? d.refundedAmount : 0
    const gross = round2((typeof d.amount === 'number' ? d.amount : 0) - refunded)
    const id = d.eventId || doc.id
    if (gross <= 0 || !d.at) {
      if (refunded > 0) fullyRefunded.add(id)
      continue
    }
    byId.set(id, {
      eventId: id,
      at: d.at,
      email: (d.email || '').trim(),
      name: (d.name || '').trim(),
      currency: (d.currency || 'ILS').toUpperCase(),
      gross,
      refunded,
      provider: providerOf({ ...d, eventId: id }),
      reported: d.reported === true,
    })
  }

  // 2) Merge any charges still only in a live key's billingHistory
  //    (e.g. pre-ledger history). Scan is admin-only + monthly, so a
  //    full read is fine at this scale.
  const keysSnap = await db.collection('productKeys').get()
  for (const doc of keysSnap.docs) {
    const d = doc.data() as {
      buyerEmail?: string
      redeemedByEmail?: string
      buyerName?: string
      subscriptionId?: string
      billingHistory?: Array<{
        at?: string
        amount?: number
        currency?: string
        eventId?: string
        saleId?: string
      }>
    }
    const email = (d.buyerEmail || d.redeemedByEmail || '').trim()
    const name = (d.buyerName || '').trim()
    const hist = Array.isArray(d.billingHistory) ? d.billingHistory : []
    for (const h of hist) {
      const t = h.at ? new Date(h.at).getTime() : NaN
      if (!Number.isFinite(t) || t < start || t >= end) continue
      const gross = typeof h.amount === 'number' ? h.amount : 0
      if (gross <= 0) continue
      // Fall back to a natural key when an old entry has no eventId.
      const id = h.eventId || `${doc.id}:${h.at}:${gross}`
      if (byId.has(id) || fullyRefunded.has(id)) continue
      byId.set(id, {
        eventId: id,
        at: h.at as string,
        email,
        name,
        currency: (h.currency || 'ILS').toUpperCase(),
        gross,
        refunded: 0,
        provider: providerOf({ subscriptionId: d.subscriptionId, saleId: h.saleId, eventId: id }),
        reported: false,
      })
    }
  }

  type Row = {
    seq: number
    eventId: string
    at: string
    email: string
    name: string
    description: string
    currency: string
    gross: number
    vat: number
    net: number
    refunded: number
    provider: Provider
    reported: boolean
  }
  const sorted = Array.from(byId.values()).sort((a, b) =>
    a.at < b.at ? -1 : a.at > b.at ? 1 : 0,
  )
  const rows: Row[] = sorted.map((r, i) => {
    const net = r.gross / (1 + frac)
    return {
      seq: i + 1,
      eventId: r.eventId,
      at: r.at,
      email: r.email,
      name: r.name,
      description: 'פריימליין · מנוי',
      currency: r.currency,
      gross: round2(r.gross),
      vat: round2(r.gross - net),
      net: round2(net),
      refunded: r.refunded,
      provider: r.provider,
      reported: r.reported,
    }
  })

  // Totals per currency.
  const totals: Record<
    string,
    { count: number; gross: number; vat: number; net: number }
  > = {}
  for (const r of rows) {
    const t = (totals[r.currency] ||= { count: 0, gross: 0, vat: 0, net: 0 })
    t.count += 1
    t.gross = round2(t.gross + r.gross)
    t.vat = round2(t.vat + r.vat)
    t.net = round2(t.net + r.net)
  }

  return res
    .status(200)
    .json({ ok: true, year, month, vatPercent, rows, totals })
}

/** Mark a single casual charge as reported to מע"מ (or undo it). Writes
 *  a durable flag onto the casualLedger entry so the עסקת אקראי tab can
 *  track what's been filed (Form 8356) and what still needs filing.
 *  The client sends the row's identifying fields so a legacy charge
 *  that only existed in billingHistory becomes a proper ledger entry
 *  the first time it's marked. */
async function handleAdminMarkCasualReported(
  req: VercelRequest,
  res: VercelResponse,
) {
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'forbidden' })
  const body = (req.body || {}) as {
    eventId?: string
    reported?: boolean
    at?: string
    amount?: number
    currency?: string
    email?: string
    name?: string
  }
  const id = (body.eventId || '').trim()
  if (!id) return res.status(400).json({ ok: false, error: 'missing eventId' })
  const reported = body.reported === true
  const patch: Record<string, unknown> = {
    reported,
    reportedAt: reported ? new Date().toISOString() : null,
    reportedBy: reported ? admin : null,
  }
  // Backfill identity for legacy/billingHistory-only rows so the entry
  // is complete and keeps showing in the report after it's marked. Never over
  // an existing entry: the row's amount is what is left after a refund, and
  // writing it as the charge would subtract the refund twice.
  const ref = getDb().collection('casualLedger').doc(id)
  const isNew = !(await ref.get()).exists
  if (isNew && typeof body.at === 'string' && body.at) patch.at = body.at
  if (isNew && typeof body.amount === 'number' && body.amount > 0)
    patch.amount = body.amount
  if (isNew && typeof body.currency === 'string' && body.currency)
    patch.currency = body.currency.toUpperCase()
  if (isNew && typeof body.email === 'string') patch.email = body.email
  if (isNew && typeof body.name === 'string') patch.name = body.name
  patch.eventId = id
  await ref.set(patch, { merge: true })
  return res.status(200).json({ ok: true, reported })
}

async function handleAdminDeleteReferral(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string; code?: string }
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const code = (body.code || '').trim()
  if (!code) return res.status(400).json({ ok: false, error: 'missing code' })
  // Delete only the partner record. Existing users/keys keep their
  // referredBy stamp for historical accuracy — the report still shows
  // the code even if the partner was removed.
  await getDb().collection('referralPartners').doc(code).delete()
  return res.status(200).json({ ok: true })
}

/** Per-partner report: signups, paying accounts, and total revenue
 *  (summed from each attributed key's billingHistory). */
async function handleAdminReferralReport(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string }
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const db = getDb()
  // Commissions are paid on the money actually kept — gross minus the
  // payment company's fee minus VAT (VAT only when receipts are OFF). Fetch the
  // settings once for the whole report.
  const [receiptsOn, vatPercent] = await Promise.all([
    receiptsEnabled(),
    casualVatRatePercent(),
  ])
  const partnersSnap = await db
    .collection('referralPartners')
    .orderBy('createdAt', 'desc')
    .get()

  // Attribute by ACTUAL charges (durable casualLedger ∪ live billing),
  // not by live keys — so a partner keeps the commission they earned
  // even after the buyer cancelled and the key was removed. Aggregate
  // once, then look each partner up by code.
  const charges = await loadAllChargesMerged()
  const byPartner = new Map<string, MergedCharge[]>()
  for (const c of charges) {
    if (!c.referredBy) continue
    byPartner.set(c.referredBy, [...(byPartner.get(c.referredBy) || []), c])
  }

  const rows = []
  for (const d of partnersSnap.docs) {
    const data = d.data() as ReferralPartnerDoc & { loginEmail?: string }
    const accounts = new Set<string>()
    const revenueByCurrency: RevMoney = {}
    // After fees + VAT — the base the commission is taken from.
    const netByCurrency: RevMoney = {}
    const refundedByCurrency: RevMoney = {}
    const earningsByCurrency: RevMoney = {}
    const providers = noSums()
    for (const c of byPartner.get(data.code) || []) {
      const b = chargeNetBreakdown(c, vatPercent, receiptsOn)
      revAdd(revenueByCurrency, c.currency, b.gross)
      revAdd(netByCurrency, c.currency, b.base)
      revAdd(refundedByCurrency, c.currency, c.refunded)
      addSums(providers, c, b.fee)
      for (const [cur, v] of Object.entries(partnerEarning(data, c, b.base))) revAdd(earningsByCurrency, cur, v)
      if (!(c.gross > 0)) continue
      if (c.email) accounts.add(c.email.toLowerCase())
      else if (c.subscriptionId) accounts.add(`sub:${c.subscriptionId}`)
    }
    const hasTerms = !!(data.commissionType && data.commissionValue)
    rows.push({
      code: data.code,
      name: data.name,
      signups: typeof data.signups === 'number' ? data.signups : 0,
      paidAccounts: accounts.size,
      revenueByCurrency,
      netByCurrency,
      refundedByCurrency,
      providers,
      loginEmail: data.loginEmail || '',
      hasLogin: Boolean(data.loginEmail),
      commissionType: hasTerms ? data.commissionType : null,
      commissionValue: hasTerms ? data.commissionValue : null,
      commissionCurrency: hasTerms ? data.commissionCurrency || 'ILS' : null,
      commissionFirstOnly: data.commissionFirstOnly === true,
      earningsByCurrency,
      visibility: resolveVisibility(data.visibility),
    })
  }
  return res.status(200).json({
    ok: true,
    partners: rows,
    receiptsEnabled: receiptsOn,
    vatPercent,
    provider: await paymentProvider(),
    rates: PROVIDER_RATES,
  })
}

/** Full drill-down for one partner: every attributed account + the
 *  revenue broken down by calendar month. */
async function handleAdminReferralDetail(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string; code?: string }
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const code = (body.code || '').trim()
  if (!code) return res.status(400).json({ ok: false, error: 'missing code' })
  const db = getDb()

  // Charges come from the durable ledger (∪ live keys) filtered to this
  // partner, so a buyer whose key was deleted or whose subscription
  // ended STILL shows up with the revenue they generated. keysSnap is
  // read alongside only to label each account's CURRENT subscription
  // status.
  const [partnerSnap, usersSnap, keysSnap, allCharges] = await Promise.all([
    db.collection('referralPartners').doc(code).get(),
    db.collection('users').where('referredBy', '==', code).get(),
    db.collection('productKeys').where('referredBy', '==', code).get(),
    loadAllChargesMerged(),
  ])
  const charges = chargesOf(code, allCharges)

  // email → current subscription status, from the live key (if any).
  const nowMs = Date.now()
  const emailToStatus = new Map<
    string,
    'active' | 'cancelled' | 'expired' | 'suspended'
  >()
  for (const k of keysSnap.docs) {
    const kd = k.data() as {
      nonPaidGrant?: boolean
      buyerEmail?: string
      redeemedByEmail?: string
      subscriptionStatus?: string
      expiresAt?: string
    }
    if (kd.nonPaidGrant) continue
    const email = (kd.buyerEmail || kd.redeemedByEmail || '').toLowerCase()
    if (!email) continue
    const expired = kd.expiresAt ? Date.parse(kd.expiresAt) < nowMs : false
    let st: 'active' | 'cancelled' | 'expired' | 'suspended'
    if (kd.subscriptionStatus === 'cancelled') st = 'cancelled'
    else if (kd.subscriptionStatus === 'suspended') st = 'suspended'
    else if (kd.subscriptionStatus === 'expired' || expired) st = 'expired'
    else st = 'active'
    emailToStatus.set(email, st)
  }

  // Everything this account paid went back.
  const returnedEmails = new Set<string>()
  const paidEmails = new Set<string>()
  const revenueByMonth: Record<string, Record<string, number>> = {}
  // First-seen info per paying email, so buyers with no user/key record
  // can still be listed as accounts below.
  const payerFirst = new Map<string, { email: string; at: string }>()
  for (const c of charges) {
    const email = c.email.toLowerCase()
    if (email) {
      ;(c.gross > 0 ? paidEmails : returnedEmails).add(email)
      const ex = payerFirst.get(email)
      if (!ex || (c.at && c.at < ex.at))
        payerFirst.set(email, { email: c.email, at: c.at || '' })
    }
    const d = c.at ? new Date(c.at) : null
    const month =
      d && !isNaN(d.getTime())
        ? `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
        : 'לא ידוע'
    revenueByMonth[month] = revenueByMonth[month] || {}
    revAdd(revenueByMonth[month], c.currency, c.gross)
  }

  // status: the subscription state shown next to each account.
  //   active/cancelled/expired/suspended — from a live key.
  //   ended  — paid in the past but the key is gone (deleted / removed).
  //   refunded — paid, and got all of it back.
  //   none   — signed up but never paid.
  const statusFor = (
    email: string,
    paid: boolean,
  ): 'active' | 'cancelled' | 'expired' | 'suspended' | 'refunded' | 'ended' | 'none' => {
    const live = emailToStatus.get(email)
    if (!paid && returnedEmails.has(email) && live !== 'active') return 'refunded'
    if (live) return live
    return paid ? 'ended' : 'none'
  }

  const seen = new Set<string>()
  const accounts: Array<{
    email: string
    createdAt: string
    paid: boolean
    status: string
    keyless?: boolean
  }> = []
  for (const d of usersSnap.docs) {
    const u = d.data() as {
      email?: string
      createdAt?: string
      referredAt?: string
    }
    const email = (u.email || '').toLowerCase()
    if (email) seen.add(email)
    const paid = paidEmails.has(email)
    accounts.push({
      email: u.email || '',
      createdAt: u.createdAt || u.referredAt || '',
      paid,
      status: statusFor(email, paid),
    })
  }
  // Paying buyers no longer present as users/keys (deleted / ended) —
  // surface them so their revenue isn't invisible. keyless flags them.
  for (const [email, info] of payerFirst) {
    if (seen.has(email)) continue
    accounts.push({
      email: info.email,
      createdAt: info.at,
      paid: paidEmails.has(email),
      status: statusFor(email, paidEmails.has(email)),
      keyless: true,
    })
  }
  accounts.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))

  // The partner's charges themselves, newest first.
  const [receiptsOn, vatPercent] = await Promise.all([receiptsEnabled(), casualVatRatePercent()])
  const terms = partnerSnap.data() as ReferralPartnerDoc | undefined
  return res.status(200).json({
    ok: true,
    accounts,
    revenueByMonth,
    charges: charges
      .map((c) => {
        const b = chargeNetBreakdown(c, vatPercent, receiptsOn)
        return adminCharge(c, b, '', partnerEarning(terms, c, b.base))
      })
      .reverse(),
  })
}

/** Payment-level export for one partner — every individual charge
 *  (initial + each recurring renewal) within an optional date range,
 *  with the buyer, their plan type, amount and timestamp. The desktop
 *  turns this into a CSV. */
async function handleAdminReferralExport(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as {
    idToken?: string
    code?: string
    fromMs?: number
    toMs?: number
  }
  const admin = await verifyAdmin2FA(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const code = (body.code || '').trim()
  if (!code) return res.status(400).json({ ok: false, error: 'missing code' })
  const fromMs = typeof body.fromMs === 'number' ? body.fromMs : null
  const toMs = typeof body.toMs === 'number' ? body.toMs : null
  const db = getDb()
  // Same net basis (after PayPal fee + VAT) as every other surface, so
  // the export stays in sync with the dashboard + revenue tab.
  const [receiptsOn, vatPercent] = await Promise.all([
    receiptsEnabled(),
    casualVatRatePercent(),
  ])

  const [partnerSnap, usersSnap, keysSnap, allCharges] = await Promise.all([
    db.collection('referralPartners').doc(code).get(),
    db.collection('users').where('referredBy', '==', code).get(),
    db.collection('productKeys').where('referredBy', '==', code).get(),
    loadAllChargesMerged(),
  ])
  const charges = chargesOf(code, allCharges)
  const terms = partnerSnap.data() as ReferralPartnerDoc | undefined

  const emailToName: Record<string, string> = {}
  for (const u of usersSnap.docs) {
    const d = u.data() as { email?: string; name?: string }
    if (d.email) emailToName[d.email.toLowerCase()] = d.name || ''
  }

  // Plan-type lookup (monthly/yearly) from live keys — used as a
  // best-effort label for charges; ledger-only charges (deleted key)
  // fall back to 'monthly'.
  const emailToPlan: Record<string, 'monthly' | 'yearly'> = {}
  const subToPlan: Record<string, 'monthly' | 'yearly'> = {}
  for (const k of keysSnap.docs) {
    const kd = k.data() as {
      nonPaidGrant?: boolean
      buyerEmail?: string
      redeemedByEmail?: string
      subscriptionId?: string
      subscriptionPlanDays?: number
      planDays?: number
    }
    if (kd.nonPaidGrant) continue
    const email = (kd.buyerEmail || kd.redeemedByEmail || '').toLowerCase()
    const days = kd.subscriptionPlanDays || kd.planDays || 30
    const planType: 'monthly' | 'yearly' = days >= 365 ? 'yearly' : 'monthly'
    if (email) emailToPlan[email] = planType
    if (kd.subscriptionId) subToPlan[kd.subscriptionId] = planType
  }

  const planFor = (c: MergedCharge): 'monthly' | 'yearly' =>
    subToPlan[c.subscriptionId] ||
    emailToPlan[c.email.toLowerCase()] ||
    'monthly'

  const payments: Array<{
    at: string
    email: string
    name: string
    planType: 'monthly' | 'yearly'
    provider: Provider
    /** what the customer was charged, what went back, what is left */
    charged: number
    refunded: number
    refundedAt: string
    amount: number
    fee: number
    vat: number
    net: number
    currency: string
    /** the partner's share of this charge */
    earning: RevMoney
  }> = []
  for (const c of charges) {
    const ms = Date.parse(c.at)
    if (isNaN(ms)) continue
    if (fromMs !== null && ms < fromMs) continue
    if (toMs !== null && ms > toMs) continue
    const b = chargeNetBreakdown(c, vatPercent, receiptsOn)
    const email = c.email.toLowerCase()
    payments.push({
      at: c.at,
      email: c.email,
      name: emailToName[email] || c.name || '',
      planType: planFor(c),
      provider: c.provider,
      charged: c.charged,
      refunded: c.refunded,
      refundedAt: c.refundedAt,
      amount: b.gross,
      fee: b.fee,
      vat: b.vat,
      net: b.net,
      currency: c.currency,
      earning: partnerEarning(terms, c, b.base),
    })
  }

  payments.sort((a, b) => a.at.localeCompare(b.at))

  // Full roster: every referred account, plus any paying buyer whose
  // user/key record is gone (deleted / ended) so the CSV still lists
  // them. The CSV lists referred accounts even with zero revenue.
  const seen = new Set<string>()
  const accounts: Array<{
    email: string
    name: string
    createdAt: string
    planType: 'monthly' | 'yearly' | null
  }> = []
  for (const u of usersSnap.docs) {
    const d = u.data() as {
      email?: string
      name?: string
      createdAt?: string
      referredAt?: string
    }
    const email = (d.email || '').toLowerCase()
    if (email) seen.add(email)
    accounts.push({
      email: d.email || '',
      name: d.name || '',
      createdAt: d.createdAt || d.referredAt || '',
      planType: emailToPlan[email] || null,
    })
  }
  const payerFirst = new Map<
    string,
    { email: string; name: string; at: string; plan: 'monthly' | 'yearly' }
  >()
  for (const c of charges) {
    const email = c.email.toLowerCase()
    if (!email) continue
    const ex = payerFirst.get(email)
    if (!ex || (c.at && c.at < ex.at))
      payerFirst.set(email, {
        email: c.email,
        name: c.name,
        at: c.at || '',
        plan: planFor(c),
      })
  }
  for (const [email, info] of payerFirst) {
    if (seen.has(email)) continue
    accounts.push({
      email: info.email,
      name: emailToName[email] || info.name || '',
      createdAt: info.at,
      planType: info.plan,
    })
  }
  accounts.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))

  const partnerName =
    (partnerSnap.data() as { name?: string } | undefined)?.name || code
  return res.status(200).json({
    ok: true,
    partner: { code, name: partnerName },
    payments,
    accounts,
    receiptsEnabled: receiptsOn,
    vatPercent,
  })
}

/* ──────────────────────────────────────────────────────────────
 *  Partner self-serve dashboard auth.
 *
 *  A partner logs in at /partner with an email + password the admin
 *  set on their referralPartners doc. They see ONLY aggregate stats
 *  for their own code — never individual customer emails (privacy).
 * ────────────────────────────────────────────────────────────── */

/** Auto-generate a readable temporary partner password (no ambiguous
 *  characters). The partner is forced to replace it on first login. */
function generatePartnerTempPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  const bytes = crypto.randomBytes(10)
  let out = ''
  for (let i = 0; i < 10; i++) out += alphabet[bytes[i] % alphabet.length]
  return out
}

/** scrypt password hash → "scrypt:<salt>:<hash>". */
function hashPartnerPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(password, salt, 32).toString('hex')
  return `scrypt:${salt}:${hash}`
}
function verifyPartnerPassword(password: string, stored: string): boolean {
  try {
    const [scheme, salt, hash] = (stored || '').split(':')
    if (scheme !== 'scrypt' || !salt || !hash) return false
    const calc = crypto.scryptSync(password, salt, 32)
    const want = Buffer.from(hash, 'hex')
    return calc.length === want.length && crypto.timingSafeEqual(calc, want)
  } catch {
    return false
  }
}

interface PartnerClaims {
  code: string
  use: 'partner'
  iat: number
  exp: number
  /** Credential epoch — must match the partner doc's credEpoch. Bumped
   *  whenever a (temp) password is (re)issued, which invalidates every
   *  existing session and forces a fresh login. */
  ep?: number
}
function signPartnerToken(code: string, ep = 0): string {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + 30 * 24 * 60 * 60 // 30 days
  const header = b64urlEncode(
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', use: 'partner' })),
  )
  const payload = b64urlEncode(
    Buffer.from(JSON.stringify({ code, use: 'partner', iat, exp, ep })),
  )
  const sig = b64urlEncode(
    crypto.createHmac('sha256', tokenSecret()).update(`${header}.${payload}`).digest(),
  )
  return `${header}.${payload}.${sig}`
}
function verifyPartnerToken(token: string): PartnerClaims | null {
  try {
    const parts = (token || '').split('.')
    if (parts.length !== 3) return null
    const [h, p, s] = parts
    const expected = crypto
      .createHmac('sha256', tokenSecret())
      .update(`${h}.${p}`)
      .digest()
    const actual = b64urlDecode(s)
    if (expected.length !== actual.length) return null
    if (!crypto.timingSafeEqual(expected, actual)) return null
    const claims = JSON.parse(b64urlDecode(p).toString('utf8')) as PartnerClaims
    if (claims.use !== 'partner' || !claims.code) return null
    if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) return null
    return claims
  } catch {
    return null
  }
}

/** Verify a partner token AND that its credential epoch still matches
 *  the partner doc — i.e. the session wasn't invalidated by a password
 *  reset. Returns the code, or null (caller responds 401). */
async function requirePartner(token: string): Promise<{ code: string } | null> {
  const claims = verifyPartnerToken(token)
  if (!claims) return null
  const snap = await getDb().collection('referralPartners').doc(claims.code).get()
  if (!snap.exists) return null
  const ep = (snap.data() as { credEpoch?: number }).credEpoch || 0
  if ((claims.ep || 0) !== ep) return null
  return { code: claims.code }
}

const chargesOf = (code: string, all: MergedCharge[]) =>
  all.filter((c) => c.referredBy === code).sort((a, b) => a.at.localeCompare(b.at))

/** A partner's charges, one row each: what came in, what was taken from it and
 *  what is theirs. No customer details. The parts are the partner's own share
 *  (before − fee − vat = earning), and add up exactly. */
function partnerCharges(list: MergedCharge[], p: ReferralPartnerDoc | undefined, vatPercent: number, receiptsOn: boolean) {
  return list.map((c) => {
    const b = chargeNetBreakdown(c, vatPercent, receiptsOn)
    const earning = partnerEarning(p, c, b.base)
    const counts = Object.keys(earning).length > 0
    const f = counts && p?.commissionType === 'percent' ? (p.commissionValue || 0) / 100 : 0
    return {
      at: c.at,
      provider: c.provider,
      kind: c.kind,
      currency: c.currency,
      charged: c.charged,
      refunded: c.refunded,
      refundedAt: c.refundedAt,
      /** all the money went back */
      returned: !(c.gross > 0),
      before: f ? { [c.currency]: b.gross * f } : earning,
      fee: f ? { [c.currency]: (b.gross - b.vat - b.base) * f } : {},
      vat: f ? { [c.currency]: b.vat * f } : {},
      earning,
    }
  })
}

/** Aggregate stats for one partner code (no customer PII). */
async function computePartnerStats(code: string) {
  const db = getDb()
  // NET is computed after PayPal fee AND after VAT (VAT only when SUMIT
  // receipts are OFF) — see chargeNetBreakdown.
  const [receiptsOn, vatPercent] = await Promise.all([
    receiptsEnabled(),
    casualVatRatePercent(),
  ])
  // Earnings come from the durable ledger (∪ live billing) filtered to
  // this partner — so the partner keeps the commission they earned even
  // after the buyer cancelled and the key was removed.
  const [partnerSnap, usersSnap, allCharges, curTermsVersion] = await Promise.all([
    db.collection('referralPartners').doc(code).get(),
    db.collection('users').where('referredBy', '==', code).get(),
    loadAllChargesMerged(),
    partnerTermsVersion(),
  ])
  const charges = chargesOf(code, allCharges)
  const data = partnerSnap.data() as ReferralPartnerDoc | undefined
  const rows = partnerCharges(charges, data, vatPercent, receiptsOn)

  // Accounts that paid and kept paying for something (all returned = didn't buy).
  const paidEmails = new Set<string>()
  const revenueByCurrency: RevMoney = {}
  const revenueByMonth: Record<string, RevMoney> = {}
  const refundedByCurrency: RevMoney = {}
  const gross: RevMoney = {}
  const net: RevMoney = {}
  const netByMonth: Record<string, RevMoney> = {}
  const feeByProvider: Record<Provider, RevMoney> = { paypal: {}, payme: {} }
  const vatShare: RevMoney = {}
  const addAll = (to: RevMoney, m: RevMoney) => {
    for (const [c, v] of Object.entries(m)) revAdd(to, c, v)
  }
  rows.forEach((r, i) => {
    const c = charges[i]
    if (c.email && c.gross > 0) paidEmails.add(c.email.toLowerCase())
    const m = c.at.slice(0, 7)
    revAdd(revenueByCurrency, c.currency, c.gross)
    revAdd((revenueByMonth[m] ||= {}), c.currency, c.gross)
    revAdd(refundedByCurrency, c.currency, c.refunded)
    addAll(gross, r.before)
    addAll(feeByProvider[c.provider], r.fee)
    addAll(vatShare, r.vat)
    addAll(net, r.earning)
    addAll((netByMonth[m] ||= {}), r.earning)
  })
  const commission =
    data?.commissionType && data?.commissionValue
      ? {
          commissionType: data.commissionType,
          commissionValue: data.commissionValue,
          commissionCurrency: data.commissionCurrency || 'ILS',
          firstOnly: data.commissionFirstOnly === true,
        }
      : null
  const vis = resolveVisibility(data?.visibility)

  // MODULAR + PARTNER-SAFE: only the fields the admin allows this
  // partner to see are returned. Gross revenue is included ONLY when
  // visibility.revenue is on.
  return {
    code,
    name: data?.name || code,
    // When the partnership was created — shown on the dashboard so the
    // partner knows the history below spans the whole partnership.
    since: typeof data?.createdAt === 'string' ? data.createdAt : null,
    link: `${REFERRAL_LINK_BASE}/?ref=${encodeURIComponent(code)}`,
    visibility: vis,
    // Onboarding gates — always returned (not visibility-gated): the
    // partner must clear these before reaching the dashboard.
    mustChangePassword: data?.mustChangePassword === true,
    // Version-aware: once the admin publishes a partner-terms doc, the
    // partner's accepted version must match the current one — otherwise
    // they're shown the accept screen again. Before any doc is published,
    // keep the legacy behavior (accepted = has a timestamp).
    termsAccepted:
      curTermsVersion === null
        ? Boolean(data?.termsAcceptedAt)
        : Boolean(data?.termsAcceptedAt) &&
          String(data?.termsVersion ?? '') === String(curTermsVersion),
    signups: vis.counts ? usersSnap.size : null,
    paidAccounts: vis.counts ? paidEmails.size : null,
    commission: vis.earnings ? commission : null,
    // Main figure shown to the partner = what is theirs after fees and VAT.
    earningsByCurrency: vis.earnings ? net : null,
    earningsByMonth: vis.earnings ? netByMonth : null,
    // For the "אחרי עמלה" breakdown: the same before any deduction, and what
    // each payment company and the VAT took from it (VAT only when receipts
    // are OFF).
    earningsGrossByCurrency: vis.earnings ? gross : null,
    earningsFeeByProvider: vis.earnings ? feeByProvider : null,
    earningsVatByCurrency: vis.earnings ? vatShare : null,
    receiptsEnabled: receiptsOn,
    revenueByCurrency: vis.revenue ? revenueByCurrency : null,
    revenueByMonth: vis.revenue ? revenueByMonth : null,
    refundedByCurrency: vis.revenue ? refundedByCurrency : null,
    // Sale by sale, newest first. A list shows how many sales there were, so
    // it needs the counts permission too; without it, only what was returned.
    sales:
      vis.earnings || vis.revenue
        ? rows
            .filter((r) => vis.counts || r.refunded > 0)
            .map((r) => ({
              at: r.at,
              provider: r.provider,
              kind: r.kind,
              currency: r.currency,
              returned: r.returned,
              partly: r.refunded > 0 && !r.returned,
              refundedAt: r.refundedAt,
              ...(vis.revenue ? { charged: r.charged, refunded: r.refunded } : {}),
              ...(vis.earnings ? { before: r.before, fee: r.fee, vat: r.vat, earning: r.earning } : {}),
            }))
            .reverse()
        : null,
  }
}

/** POST { email, password } → { ok, token, partner } */
async function handlePartnerLogin(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as { email?: string; password?: string }
  const email = (body.email || '').trim().toLowerCase()
  const password = body.password || ''
  if (!email || !password) {
    return res.status(400).json({ ok: false, error: 'יש להזין מייל וסיסמה' })
  }
  const snap = await getDb()
    .collection('referralPartners')
    .where('loginEmail', '==', email)
    .limit(1)
    .get()
  if (snap.empty) {
    return res.status(401).json({ ok: false, error: 'מייל או סיסמה שגויים' })
  }
  const doc = snap.docs[0]
  const data = doc.data() as { passwordHash?: string; credEpoch?: number }
  if (!data.passwordHash || !verifyPartnerPassword(password, data.passwordHash)) {
    return res.status(401).json({ ok: false, error: 'מייל או סיסמה שגויים' })
  }
  const token = signPartnerToken(doc.id, data.credEpoch || 0)
  const stats = await computePartnerStats(doc.id)
  return res.status(200).json({ ok: true, token, partner: stats })
}

/** POST { token } → { ok, partner } (fresh aggregates) */
async function handlePartnerStats(req: VercelRequest, res: VercelResponse) {
  const body = (req.body || {}) as { token?: string }
  const claims = await requirePartner(body.token || '')
  if (!claims) return res.status(401).json({ ok: false, error: 'unauthorized' })
  const stats = await computePartnerStats(claims.code)
  return res.status(200).json({ ok: true, partner: stats })
}

/** POST { token, newPassword } — partner sets their own (permanent)
 *  password on first login, replacing the admin-issued temp one and
 *  clearing the must-change flag. Returns a fresh token + stats. */
async function handlePartnerChangePassword(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = (req.body || {}) as { token?: string; newPassword?: string }
  const claims = await requirePartner(body.token || '')
  if (!claims) return res.status(401).json({ ok: false, error: 'unauthorized' })
  const newPassword = body.newPassword || ''
  if (newPassword.length < 6) {
    return res
      .status(400)
      .json({ ok: false, error: 'סיסמה חייבת להיות לפחות 6 תווים' })
  }
  const ref = getDb().collection('referralPartners').doc(claims.code)
  const snap = await ref.get()
  if (!snap.exists) {
    return res.status(404).json({ ok: false, error: 'שותף לא קיים' })
  }
  await ref.update({
    passwordHash: hashPartnerPassword(newPassword),
    mustChangePassword: false,
  })
  // Keep the same epoch — the partner is changing their OWN password, so
  // their current session should stay valid.
  const ep = (snap.data() as { credEpoch?: number }).credEpoch || 0
  const token = signPartnerToken(claims.code, ep)
  const stats = await computePartnerStats(claims.code)
  return res.status(200).json({ ok: true, token, partner: stats })
}

/** POST { token } — partner accepts the partnership terms. */
async function handlePartnerAcceptTerms(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = (req.body || {}) as { token?: string }
  const claims = await requirePartner(body.token || '')
  if (!claims) return res.status(401).json({ ok: false, error: 'unauthorized' })
  const ref = getDb().collection('referralPartners').doc(claims.code)
  if (!(await ref.get()).exists) {
    return res.status(404).json({ ok: false, error: 'שותף לא קיים' })
  }
  // Stamp the CURRENT published partner-terms version (from the DB) so a
  // later admin edit that bumps the version forces this partner to
  // re-accept on next login. Falls back to the legacy constant when the
  // admin hasn't published a doc yet.
  const ver = await partnerTermsVersion()
  await ref.update({
    termsAcceptedAt: new Date().toISOString(),
    termsVersion: ver === null ? PARTNER_TERMS_VERSION : String(ver),
  })
  const stats = await computePartnerStats(claims.code)
  return res.status(200).json({ ok: true, partner: stats })
}

/** POST { idToken, code, loginEmail?, regenerate? } — admin updates a
 *  partner's dashboard login email and/or RE-ISSUES credentials. The
 *  password is never typed by the admin: `regenerate:true` auto-creates
 *  a fresh temp password, forces the first-login flow again, and emails
 *  it. Passing only loginEmail just changes the address. */
async function handleAdminSetReferralCredentials(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as {
    idToken?: string
    code?: string
    loginEmail?: string
    regenerate?: boolean
  }
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const code = (body.code || '').trim()
  const loginEmail = (body.loginEmail || '').trim().toLowerCase()
  const regenerate = body.regenerate === true
  if (!code) return res.status(400).json({ ok: false, error: 'missing code' })
  if (loginEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(loginEmail)) {
    return res.status(400).json({ ok: false, error: 'מייל לא תקין' })
  }
  const db = getDb()
  const ref = db.collection('referralPartners').doc(code)
  const existingSnap = await ref.get()
  if (!existingSnap.exists) {
    return res.status(404).json({ ok: false, error: 'שותף לא קיים' })
  }
  const existingData = existingSnap.data() as ReferralPartnerDoc & {
    loginEmail?: string
  }
  // Email must be unique across partners (login looks up by it).
  if (loginEmail) {
    const dup = await db
      .collection('referralPartners')
      .where('loginEmail', '==', loginEmail)
      .get()
    if (dup.docs.some((d) => d.id !== code)) {
      return res
        .status(409)
        .json({ ok: false, error: 'המייל הזה כבר משויך לשותף אחר' })
    }
  }
  const recipient = loginEmail || existingData.loginEmail || ''
  if (regenerate && !recipient) {
    return res
      .status(400)
      .json({ ok: false, error: 'צריך מייל כניסה כדי לשלוח סיסמה' })
  }
  const update: Record<string, unknown> = {}
  if (loginEmail) update.loginEmail = loginEmail
  let tempPassword = ''
  if (regenerate) {
    tempPassword = generatePartnerTempPassword()
    update.passwordHash = hashPartnerPassword(tempPassword)
    // Re-issued credentials → force change + re-accept terms again, and
    // bump the epoch so any existing partner session is logged out and
    // must re-login with the new temp password (and hit the gate).
    update.mustChangePassword = true
    update.termsAcceptedAt = null
    update.credEpoch = Date.now()
  }
  if (Object.keys(update).length === 0) {
    return res.status(400).json({ ok: false, error: 'אין מה לעדכן' })
  }
  await ref.update(update)

  let emailSent = false
  if (regenerate && recipient) {
    const commissionLabel = commissionLabelHe(
      existingData.commissionType,
      existingData.commissionValue,
      existingData.commissionCurrency,
      existingData.commissionFirstOnly === true,
    )
    try {
      await sendPartnerWelcomeEmail({
        to: recipient,
        name: existingData.name || code,
        code,
        password: tempPassword,
        commissionLabel,
      })
      emailSent = true
    } catch (e) {
      console.warn('[partner] welcome email failed (ignored):', e)
    }
  }
  return res
    .status(200)
    .json({ ok: true, tempPassword: tempPassword || undefined, emailSent })
}

/** POST { idToken, code, commissionType, commissionValue, commissionCurrency? }
 *  — admin sets/updates a partner's commission agreement. Send
 *  commissionType:'none' (or invalid) to clear it. */
async function handleAdminSetReferralCommission(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as { idToken?: string; code?: string }
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const code = (body.code || '').trim()
  if (!code) return res.status(400).json({ ok: false, error: 'missing code' })
  const db = getDb()
  const ref = db.collection('referralPartners').doc(code)
  const snap = await ref.get()
  if (!snap.exists) {
    return res.status(404).json({ ok: false, error: 'שותף לא קיים' })
  }
  const existing = snap.data() as ReferralPartnerDoc & { loginEmail?: string }
  // 'ללא עמלה' (not the "to be decided" wording) when there's no agreement
  // — clearer for the before/after change email.
  const labelFor = (
    t: 'percent' | 'fixed' | undefined | null,
    v: number | undefined | null,
    c: string | undefined | null,
    f: boolean,
  ): string => (!t || !v ? 'ללא עמלה' : commissionLabelHe(t, v, c, f))
  const oldLabel = labelFor(
    existing.commissionType,
    existing.commissionValue,
    existing.commissionCurrency,
    existing.commissionFirstOnly === true,
  )

  const commission = parseCommission(
    req.body as {
      commissionType?: unknown
      commissionValue?: unknown
      commissionCurrency?: unknown
    },
  )
  const firstOnly =
    (req.body as { commissionFirstOnly?: unknown }).commissionFirstOnly === true
  if (commission) {
    await ref.update({
      commissionType: commission.commissionType,
      commissionValue: commission.commissionValue,
      commissionCurrency: commission.commissionCurrency,
      commissionFirstOnly: firstOnly,
    })
  } else {
    // Clear the agreement.
    await ref.update({
      commissionType: FieldValue.delete(),
      commissionValue: FieldValue.delete(),
      commissionCurrency: FieldValue.delete(),
      commissionFirstOnly: FieldValue.delete(),
    })
  }
  const newLabel = commission
    ? commissionLabelHe(
        commission.commissionType,
        commission.commissionValue,
        commission.commissionCurrency,
        firstOnly,
      )
    : 'ללא עמלה'

  // Transparency: email the partner the before/after when their reward
  // terms actually change (and they have a dashboard login). Best-effort.
  if (existing.loginEmail && oldLabel !== newLabel) {
    try {
      await sendPartnerCommissionChangeEmail({
        to: existing.loginEmail,
        name: existing.name || code,
        oldLabel,
        newLabel,
      })
    } catch (e) {
      console.warn('[partner] commission-change email failed (ignored):', e)
    }
  }
  return res.status(200).json({ ok: true })
}

/** POST { idToken, code, visibility:{revenue,earnings,counts} } — admin
 *  sets what the partner sees on their dashboard. */
async function handleAdminSetReferralVisibility(
  req: VercelRequest,
  res: VercelResponse,
) {
  const body = req.body as {
    idToken?: string
    code?: string
    visibility?: { revenue?: boolean; earnings?: boolean; counts?: boolean }
  }
  const admin = await verifyAdminStepUp(req)
  if (!admin) return res.status(403).json({ ok: false, error: 'admin only' })
  const code = (body.code || '').trim()
  if (!code) return res.status(400).json({ ok: false, error: 'missing code' })
  const ref = getDb().collection('referralPartners').doc(code)
  if (!(await ref.get()).exists) {
    return res.status(404).json({ ok: false, error: 'שותף לא קיים' })
  }
  await ref.update({ visibility: resolveVisibility(body.visibility) })
  return res.status(200).json({ ok: true })
}

/** ADMIN manual attribution — durably assign a buyer's past charges to a
 *  partner by the buyer's email. The fix for "a partner sale was lost
 *  because the buyer was never ref-bound, or the account/key was later
 *  deleted": writes `referredBy` straight onto the durable casualLedger
 *  entries (which survive account/key deletion), and best-effort onto the
 *  live key + user account if they still exist. Step-up required. Money
 *  operation — only ADDS attribution, idempotent (re-running is a no-op).
 *  POST { idToken, code, email } → { ok, ledgerCount, keyCount, userUpdated } */
async function handleAdminAttributeReferral(
  req: VercelRequest,
  res: VercelResponse,
) {
  if (!(await verifyAdminStepUp(req))) {
    return res.status(403).json({ ok: false, error: 'admin only' })
  }
  const body = (req.body || {}) as { code?: string; email?: string }
  const code = (body.code || '').trim()
  const email = (body.email || '').trim()
  const target = email.toLowerCase()
  if (!code || !target) {
    return res.status(400).json({ ok: false, error: 'חסר קוד שותף או אימייל' })
  }
  const db = getDb()
  if (!(await db.collection('referralPartners').doc(code).get()).exists) {
    return res.status(404).json({ ok: false, error: 'שותף לא קיים' })
  }

  let ledgerCount = 0
  let keyCount = 0
  let userUpdated = false

  // 1) The durable record — stamp referredBy on every casualLedger charge
  //    for this email. casualLedger is one small doc per charge.
  try {
    const snap = await db.collection('casualLedger').get()
    let batch = db.batch()
    let ops = 0
    for (const doc of snap.docs) {
      const d = doc.data() as { email?: string; referredBy?: string }
      if ((d.email || '').toLowerCase() === target && d.referredBy !== code) {
        batch.set(doc.ref, { referredBy: code }, { merge: true })
        ledgerCount += 1
        ops += 1
        if (ops === 400) {
          await batch.commit()
          batch = db.batch()
          ops = 0
        }
      }
    }
    if (ops > 0) await batch.commit()
  } catch (e) {
    return res.status(500).json({ ok: false, error: 'ledger: ' + (e as Error).message })
  }

  // 2) Best-effort: live keys for this buyer (so the live view + future
  //    renewals attribute too). Keys may be gone — that's fine.
  try {
    for (const field of ['buyerEmail', 'redeemedByEmail'] as const) {
      const ks = await db.collection('productKeys').where(field, '==', email).get()
      for (const doc of ks.docs) {
        const kd = doc.data() as { referredBy?: string }
        if (kd.referredBy !== code) {
          await doc.ref.set({ referredBy: code }, { merge: true })
          keyCount += 1
        }
      }
    }
  } catch {
    /* best-effort */
  }

  // 3) Best-effort: the user account, if it still exists, so it counts as
  //    a referred signup and any future charge attributes automatically.
  try {
    const { getAuth } = await import('firebase-admin/auth')
    const rec = await getAuth(getFirebase()).getUserByEmail(email)
    const uref = db.collection('users').doc(rec.uid)
    const usnap = await uref.get()
    const had = (usnap.data() as { referredBy?: string } | undefined)?.referredBy
    if (had !== code) {
      await uref.set(
        { referredBy: code, referredAt: new Date().toISOString() },
        { merge: true },
      )
      userUpdated = true
    }
  } catch {
    /* no account (deleted/guest) — the ledger stamp above is what counts */
  }

  return res.status(200).json({ ok: true, ledgerCount, keyCount, userUpdated })
}

/** Stamp a referral onto a freshly-created account. Best-effort —
 *  an unknown code is silently ignored, and any error never fails
 *  the signup. */
async function stampReferralOnSignup(
  uid: string,
  rawRef: string | undefined,
): Promise<void> {
  const code = (rawRef || '').trim().slice(0, 40)
  if (!code) return
  try {
    const db = getDb()
    const partnerRef = db.collection('referralPartners').doc(code)
    if (!(await partnerRef.get()).exists) return // unknown code → ignore
    await db
      .collection('users')
      .doc(uid)
      .set(
        { referredBy: code, referredAt: new Date().toISOString() },
        { merge: true },
      )
    await partnerRef
      .update({ signups: FieldValue.increment(1) })
      .catch(() => undefined)
  } catch (err) {
    console.warn('[referral] stamp on signup failed (continuing):', err)
  }
}
