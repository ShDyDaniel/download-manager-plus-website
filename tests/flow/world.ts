// The world the payment tests run in: the REAL api/paypal.ts handlers, the
// Firestore + Auth emulators, and a pretend PayPal that behaves like the real
// one where it matters to us — subscriptions, charges, refunds, webhooks that
// are delivered again when we don't answer 2xx. Nothing here can reach the
// internet: every fetch that isn't PayPal's API is refused.
import crypto from 'node:crypto'

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8085'
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099'
process.env.GCLOUD_PROJECT = 'demo-frameline'
process.env.PAYPAL_ENV = 'sandbox'
process.env.PAYPAL_CLIENT_ID = 'test-client'
process.env.PAYPAL_CLIENT_SECRET = 'test-secret'
process.env.PAYPAL_WEBHOOK_ID = 'WH-TEST'
process.env.RENEW_TOKEN_SECRET = 'flow-tests-only'
process.env.TELEGRAM_ALERT_BOT_TOKEN = 'test'
process.env.TELEGRAM_ALERT_CHAT_ID = 'test'
for (const k of ['GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SUMIT_API_KEY', 'SUMIT_COMPANY_ID', 'CF_API_TOKEN']) delete process.env[k]
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  project_id: 'demo-frameline',
  client_email: 'test@demo-frameline.iam.gserviceaccount.com',
  private_key: privateKey,
})

export const DAY = 86_400_000
type Charge = { id: string; amount: number; time: string; refunded: number; status: string }
type Sub = {
  id: string
  plan_id: string
  status: string
  email: string
  start_time: string
  setupFee: number
  charges: Charge[]
  /** charges PayPal has made but doesn't show yet */
  hideLastPayment?: boolean
  cancelReason?: string
}
type Plan = { id: string; name: string; billing_cycles: { tenure_type: string; frequency: { interval_unit: string }; pricing_scheme: { fixed_price: { value: string } } }[] }

const id = (p: string) => `${p}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`

export const pp = {
  subs: new Map<string, Sub>(),
  plans: new Map<string, Plan>(),
  refundIds: new Map<string, { id: string; amount: number }>(),
  calls: [] as string[],
  /** Make matching calls fail: how many times, with which status. */
  failures: [] as { match: RegExp; times: number; status: number; body?: unknown }[],
  /** subscription payments known only to the old sale endpoint */
  v1Only: false,
  fail(match: RegExp, times = 1, status = 500, body?: unknown) {
    this.failures.push({ match, times, status, body })
  },
  live(): Sub[] {
    return [...this.subs.values()].filter((s) => s.status === 'ACTIVE' || s.status === 'SUSPENDED')
  },
  reset() {
    this.subs.clear()
    this.plans.clear()
    this.refundIds.clear()
    this.calls.length = 0
    this.failures.length = 0
    this.v1Only = false
  },
}
export const telegrams: string[] = []

const J = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const issue = (status: number, name: string, code: string) =>
  J(status, { name, message: 'The requested action could not be performed', details: [{ issue: code }] })

function paypal(method: string, path: string, body: Record<string, any>, headers: Record<string, string>): Response {
  pp.calls.push(`${method} ${path}`)
  const f = pp.failures.find((x) => x.times > 0 && x.match.test(`${method} ${path}`))
  if (f) {
    f.times--
    return J(f.status, f.body ?? { name: 'INTERNAL_SERVER_ERROR', message: 'An internal server error occurred' })
  }
  if (path === '/v1/oauth2/token') return J(200, { access_token: 'T', expires_in: 3600 })
  if (path === '/v1/notifications/verify-webhook-signature')
    return J(200, { verification_status: body.transmission_sig === 'good' ? 'SUCCESS' : 'FAILURE' })
  if (path === '/v1/catalogs/products') return J(201, { id: id('PROD') })
  if (path === '/v1/billing/plans' && method === 'POST') {
    const p = { ...body, id: id('P'), status: 'ACTIVE' } as unknown as Plan
    pp.plans.set(p.id, p)
    return J(201, p)
  }
  let m = /^\/v1\/billing\/plans\/([^/]+)(\/activate)?$/.exec(path)
  if (m) {
    const p = pp.plans.get(m[1])
    if (!p) return issue(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID')
    return m[2] ? issue(422, 'UNPROCESSABLE_ENTITY', 'PLAN_STATUS_INVALID') : J(200, p)
  }
  if (path === '/v1/billing/subscriptions' && method === 'POST') {
    if (!pp.plans.has(body.plan_id)) return issue(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID')
    if (body.start_time && Date.parse(body.start_time) <= Date.now()) return issue(400, 'INVALID_REQUEST', 'INVALID_START_TIME')
    const s: Sub = {
      id: id('I'),
      plan_id: body.plan_id,
      status: 'APPROVAL_PENDING',
      email: body.subscriber.email_address,
      start_time: body.start_time || new Date().toISOString(),
      setupFee: Number(body.plan?.payment_preferences?.setup_fee?.value || 0),
      charges: [],
    }
    pp.subs.set(s.id, s)
    return J(201, { id: s.id, status: s.status, links: [{ rel: 'approve', href: `https://paypal.test/${s.id}`, method: 'GET' }] })
  }
  m = /^\/v1\/billing\/subscriptions\/([^/?]+)(\/cancel|\/transactions\?.*)?$/.exec(path)
  if (m) {
    const s = pp.subs.get(m[1])
    if (!s) return issue(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID')
    if (m[2] === '/cancel') {
      if (s.status !== 'ACTIVE' && s.status !== 'SUSPENDED') return issue(422, 'UNPROCESSABLE_ENTITY', 'SUBSCRIPTION_STATUS_INVALID')
      s.status = 'CANCELLED'
      s.cancelReason = body.reason
      outbox.push({ event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: { id: s.id } })
      return J(204)
    }
    if (m[2])
      return J(200, {
        transactions: s.charges.map((c) => ({
          id: c.id,
          status: c.status,
          time: c.time,
          amount_with_breakdown: { gross_amount: { value: c.amount.toFixed(2), currency_code: 'ILS' } },
        })),
      })
    const last = s.hideLastPayment ? undefined : s.charges.at(-1)
    return J(200, {
      id: s.id,
      plan_id: s.plan_id,
      status: s.status,
      start_time: s.start_time,
      subscriber: { email_address: s.email, name: { given_name: 'Test', surname: 'Buyer' } },
      billing_info: last ? { last_payment: { amount: { value: last.amount.toFixed(2) } } } : {},
    })
  }
  m = /^\/v2\/payments\/captures\/([^/]+)\/refund$/.exec(path) || /^\/v1\/payments\/sale\/([^/]+)\/refund$/.exec(path)
  if (m) {
    if (pp.v1Only && path.startsWith('/v2/')) return issue(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID')
    const rid = headers['PayPal-Request-Id']
    if (rid && pp.refundIds.has(rid)) return J(200, pp.refundIds.get(rid))
    const s = [...pp.subs.values()].find((x) => x.charges.some((c) => c.id === m![1]))
    const c = s?.charges.find((x) => x.id === m![1])
    if (!s || !c) return issue(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID')
    const amount = Number(body.amount?.value ?? body.amount?.total ?? c.amount - c.refunded)
    if (amount > c.amount - c.refunded + 0.001 || amount <= 0) return issue(422, 'UNPROCESSABLE_ENTITY', 'REFUND_AMOUNT_EXCEEDED')
    c.refunded = Math.round((c.refunded + amount) * 100) / 100
    c.status = c.refunded >= c.amount - 0.001 ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
    const r = { id: id('REF'), amount }
    if (rid) pp.refundIds.set(rid, r)
    outbox.push(refundEvent(s, c, r.id, amount))
    return J(201, r)
  }
  return J(404, { name: 'NO_ROUTE', message: `${method} ${path}` })
}

const refundEvent = (s: Sub, c: Charge, rid: string, amount: number) => ({
  event_type: 'PAYMENT.SALE.REFUNDED',
  resource: { id: rid, sale_id: c.id, billing_agreement_id: s.id, state: 'completed', amount: { total: `-${amount.toFixed(2)}`, currency: 'ILS' } },
})

const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input))
  if (url.hostname === 'api-m.sandbox.paypal.com') {
    const raw = typeof init?.body === 'string' ? init.body : ''
    let body = {}
    try { body = JSON.parse(raw) } catch { /* form body */ }
    return paypal(init?.method || 'GET', url.pathname + url.search, body, (init?.headers || {}) as Record<string, string>)
  }
  if (url.hostname === 'api.telegram.org') {
    telegrams.push(JSON.parse(String(init?.body)).text)
    return J(200, { ok: true })
  }
  if (url.hostname === '127.0.0.1') return realFetch(input, init)
  throw new Error(`network is off in the payment tests: ${url.host}`)
}) as typeof fetch

const mod = await import('../../api/paypal.ts')
const handler = mod.default as unknown as (req: unknown, res: unknown) => Promise<unknown>
const { getApps } = await import('firebase-admin/app')
const { getFirestore } = await import('firebase-admin/firestore')

/** Entering a key in the app (api/keys/redeem.ts). */
export const redeem = async (key: string, uid: string, email: string) =>
  call((await import('../../api/keys/redeem.ts')).default, {}, { key, sessionToken: session(uid, email) })
export const api = (action: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  call(handler, { action }, body, headers)
async function call(fn: any, query: object, body: unknown, headers: Record<string, string> = {}) {
  let status = 200
  let json: any = null
  const res: any = {
    statusCode: 200,
    setHeader() { return res },
    status(c: number) { status = c; return res },
    json(o: unknown) { json = o; return res },
    send(o: unknown) { json = o; return res },
    end() { return res },
  }
  await fn({ method: 'POST', query, headers: { 'x-forwarded-for': '10.0.0.1', ...headers }, body, socket: {} }, res)
  return { status, json }
}
await api('get-pricing') // makes the app initialise firebase-admin
export const db = getFirestore(getApps().find((a) => a.name === '[DEFAULT]')!)

/* ── Webhooks ── */
type Ev = { id?: string; event_type: string; resource: unknown }
export const outbox: Ev[] = []
export async function deliver(ev: Ev, sig = 'good') {
  ev.id ??= id('WH')
  return api('webhook', ev, {
    'paypal-transmission-id': ev.id,
    'paypal-transmission-time': new Date().toISOString(),
    'paypal-cert-url': 'https://api.sandbox.paypal.com/cert',
    'paypal-auth-algo': 'SHA256withRSA',
    'paypal-transmission-sig': sig,
  })
}
/** Deliver everything waiting, again and again while we refuse it (like
 *  PayPal, which retries for three days). Returns what was never accepted. */
export async function flush(maxTries = 6): Promise<Ev[]> {
  const dead: Ev[] = []
  while (outbox.length) {
    const ev = outbox.shift()!
    let ok = false
    for (let i = 0; i < maxTries && !ok; i++) {
      const r = await deliver(ev)
      ok = r.status >= 200 && r.status < 300
    }
    if (!ok) dead.push(ev)
  }
  return dead
}

const fee = (n: number) => Number((n * 0.034 + 1.2).toFixed(2))
const saleEvent = (s: Sub, c: Charge): Ev => ({
  event_type: 'PAYMENT.SALE.COMPLETED',
  resource: {
    id: c.id,
    amount: { total: c.amount.toFixed(2), currency: 'ILS' },
    billing_agreement_id: s.id,
    transaction_fee: { value: fee(c.amount).toFixed(2), currency: 'ILS' },
  },
})
function charge(s: Sub, amount: number): Ev {
  const c = { id: id('SALE'), amount, time: new Date().toISOString(), refunded: 0, status: 'COMPLETED' }
  s.charges.push(c)
  return saleEvent(s, c)
}
/** The buyer approves in PayPal's window. */
export function approve(subId: string, order: 'activated-first' | 'sale-first' = 'activated-first') {
  const s = pp.subs.get(subId)!
  s.status = 'ACTIVE'
  const evs: Ev[] = [{ event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: subId } }]
  const now = Date.parse(s.start_time) <= Date.now() + 1000
  const plan = pp.plans.get(s.plan_id)!
  if (s.setupFee > 0) evs.push(charge(s, s.setupFee))
  if (now) evs.push(charge(s, Number(plan.billing_cycles[0].pricing_scheme.fixed_price.value)))
  if (order === 'sale-first') evs.reverse()
  outbox.push(...evs)
  return evs
}
/** The next recurring charge. */
export function renew(subId: string): Ev {
  const s = pp.subs.get(subId)!
  const plan = pp.plans.get(s.plan_id)!
  const ev = charge(s, Number(plan.billing_cycles.at(-1)!.pricing_scheme.fixed_price.value))
  outbox.push(ev)
  return ev
}
export function refundInDashboard(subId: string, amount?: number) {
  const s = pp.subs.get(subId)!
  const c = s.charges.at(-1)!
  const a = amount ?? c.amount - c.refunded
  c.refunded += a
  c.status = c.refunded >= c.amount - 0.001 ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
  outbox.push(refundEvent(s, c, id('REF'), a))
}

/* ── Accounts, tokens, keys ── */
const b64 = (s: string) => Buffer.from(s).toString('base64url')
function sign(claims: object, header: object = { alg: 'HS256', typ: 'JWT' }) {
  const h = b64(JSON.stringify(header))
  const p = b64(JSON.stringify(claims))
  return `${h}.${p}.${crypto.createHmac('sha256', process.env.RENEW_TOKEN_SECRET!).update(`${h}.${p}`).digest('base64url')}`
}
const nowS = () => Math.floor(Date.now() / 1000)
export const session = (uid: string, email: string, subscriptionIds: string[] = []) =>
  sign({ uid, email, subscriptionIds, iat: nowS(), exp: nowS() + 3600 })
export const renewToken = (uid: string, key: string, ttl = 3600) => sign({ uid, key, exp: nowS() + ttl })

const ADMIN = /const ADMIN_EMAILS = \['([^']+)'/.exec((await import('node:fs')).readFileSync(new URL('../../api/paypal.ts', import.meta.url), 'utf8'))![1]
export async function makeUser(uid: string, email: string) {
  const { getAuth } = await import('firebase-admin/auth')
  const auth = getAuth(getApps().find((a) => a.name === '[DEFAULT]')!)
  await auth.deleteUser(uid).catch(() => {})
  await auth.createUser({ uid, email, emailVerified: true })
  await db.collection('users').doc(uid).set({ email, subscription: 'free' })
}
/** What the admin panel sends with every action (idToken + 2FA + passkey). */
export async function adminBody(extra: object) {
  await makeUser('admin-uid', ADMIN)
  const idToken = `${b64(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64(
    JSON.stringify({ sub: 'admin-uid', user_id: 'admin-uid', email: ADMIN, email_verified: true, aud: 'demo-frameline', iss: 'https://securetoken.google.com/demo-frameline', iat: nowS(), auth_time: nowS(), exp: nowS() + 3600, firebase: { sign_in_provider: 'password', identities: {} } }),
  )}.`
  return {
    idToken,
    adminToken: sign({ email: ADMIN, use: 'admin', iat: nowS(), exp: nowS() + 3600 }),
    stepUpToken: sign({ email: ADMIN, use: 'admin-stepup', iat: nowS(), exp: nowS() + 100 }),
    ...extra,
  }
}

export type Key = Record<string, any> & { id: string }
export async function keys(): Promise<Key[]> {
  return (await db.collection('productKeys').get()).docs.map((d) => ({ ...d.data(), id: d.id }))
}
export async function onlyKey(): Promise<Key> {
  const k = await keys()
  if (k.length !== 1) throw new Error(`expected one key, found ${k.length}`)
  return k[0]
}
export const ledger = async () => (await db.collection('casualLedger').get()).docs.map((d) => ({ ...d.data(), id: d.id }) as Key)

/** Let time pass for a key and its subscription (moves everything back). */
export async function daysPass(keyId: string, days: number) {
  const ref = db.collection('productKeys').doc(keyId)
  const k = (await ref.get()).data()!
  const back = (iso?: string | null) => (iso ? new Date(Date.parse(iso) - days * DAY).toISOString() : iso)
  await ref.update({
    expiresAt: back(k.expiresAt),
    subscriptionStartedAt: back(k.subscriptionStartedAt) ?? null,
    ...(k.activationCharge ? { 'activationCharge.at': back(k.activationCharge.at) } : {}),
    ...(k.scheduledChange ? { 'scheduledChange.startAt': back(k.scheduledChange.startAt) } : {}),
    billingHistory: (k.billingHistory || []).map((b: { at: string }) => ({ ...b, at: back(b.at) })),
  })
  for (const s of pp.subs.values()) {
    s.start_time = back(s.start_time)!
    for (const c of s.charges) c.time = back(c.time)!
  }
}

export async function resetWorld() {
  await realFetch(`http://127.0.0.1:8085/emulator/v1/projects/demo-frameline/databases/(default)/documents`, { method: 'DELETE' })
  pp.reset()
  outbox.length = 0
  telegrams.length = 0
  const t = (m: number, y: number) => ({ priceMonthly: m, priceMonthlySale: 0, priceYearly: y, priceYearlySale: 0 })
  await db.doc('appConfig/tiers').set({
    tiers: { free: t(0, 0), basic: t(29.9, 299), pro: t(49.9, 499), ultra: t(89.9, 899) },
    pricesIncludeVat: true,
    vatPercent: 18,
    cancelFeePct: 10,
  })
  await db.doc('appConfig/pricing').set({ monthly: { regular: 49.9 }, yearly: { regular: 499 }, currency: 'ILS' })
}

/** A finished purchase; returns the key. */
export async function buy(a: { plan?: 'monthly' | 'yearly'; tier?: string; email?: string; uid?: string; coupon?: string; renewToken?: string } = {}) {
  const email = a.email ?? 'buyer@gmail.com'
  const r = await api('create-subscription', {
    plan: a.plan ?? 'monthly',
    tier: a.tier ?? 'pro',
    ...(a.renewToken ? { renewToken: a.renewToken } : { email }),
    ...(a.uid ? { sessionToken: session(a.uid, email) } : {}),
    ...(a.coupon ? { coupon: a.coupon } : {}),
  })
  if (!r.json?.ok) throw new Error(`create-subscription: ${r.status} ${r.json?.error}`)
  approve(r.json.subscriptionId)
  const dead = await flush()
  if (dead.length) throw new Error(`webhooks never accepted: ${dead.map((d) => d.event_type)}`)
  return r.json.subscriptionId as string
}
