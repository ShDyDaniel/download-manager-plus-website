// The world the payment tests run in: the REAL api/paypal.ts handlers, the
// Firestore + Auth emulators, and a pretend PayPal that behaves like the real
// one where it matters to us — subscriptions, charges, refunds, webhooks that
// are delivered again when we don't answer 2xx. Nothing here can reach the
// internet: every fetch that isn't PayPal's API is refused.
//
// PAYMENTS=payme runs the same world with PayMe as the payment company: the
// pretend PayMe (paymeApi) keeps its subscriptions in the same `pp.subs`, by
// our id, so every test about PayPal customers is also a test about PayMe's.
import crypto from 'node:crypto'
import nodemailer from 'nodemailer'

export const PAYME = process.env.PAYMENTS === 'payme'
const PROJECT = PAYME ? 'demo-frameline-payme' : 'demo-frameline'

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8085'
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099'
process.env.GCLOUD_PROJECT = PROJECT
if (PAYME) Object.assign(process.env, { PAYME_ENV: 'sandbox', PAYME_SELLER_ID: 'MPL-TEST', PAYME_PUBLIC_KEY: 'pk-test', CRON_SECRET: 'cron-test' })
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
  project_id: PROJECT,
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
  /** PayMe only */
  payme?: { id: string; code: number; price: number; start: string; failed?: boolean }
  sale?: { id: string; amount: number; state: 'initial' | 'challenge' | 'paid' | 'failed' }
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
/** Mail that went out (only after sumit.on(), which sets a mailbox). */
export const mails: { to: string; subject: string; html: string; attachments?: unknown[] }[] = []
export const mailDown = { times: 0 }
;(nodemailer as any).createTransport = () => ({
  async sendMail(m: any) {
    if (mailDown.times-- > 0) throw new Error('mailbox is full')
    mails.push(m)
  },
})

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

/* ── The pretend PayMe ── */
type PmCall = { path: string; body: Record<string, any> }
export const pm = {
  calls: [] as PmCall[],
  /** Carry out the next matching call, but lose the answer on the way. */
  loseAnswer: [] as RegExp[],
  subCode: 1000,
}
const no = (code: number, details: string) => J(500, { status_code: 1, status_error_code: code, status_error_details: details })
const agorot = (n: number) => Math.round(n * 100)
const ilStamp = (iso: string) => new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Jerusalem' })
const saleOut = (c: { id: string; amount: number; time: string; status: string; refunded?: number }) => ({
  sale_payme_id: c.id,
  sale_status: { COMPLETED: 'completed', REFUNDED: 'refunded', PARTIALLY_REFUNDED: 'partial-refund' }[c.status] ?? c.status,
  sale_price: agorot(c.amount),
  sale_currency: 'ILS',
  sale_created: ilStamp(c.time),
  sale_paid_date: ilStamp(c.time),
  sale_vat: '0.18',
  sale_fees: { sale_processing_fee_total: Math.round(c.amount * 1.2), sale_processing_charge: '1.00' },
})
const pmId = (p: string) => `${p}${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`
const pmCharge = (s: Sub, amount: number, cid = pmId('SALE')) => {
  const c = { id: cid, amount, time: new Date().toISOString(), refunded: 0, status: 'COMPLETED' }
  s.charges.push(c)
  return c
}
const refundRows = new Map<string, { payme_transaction_id: string; transaction_action: string; transaction_price: number; transaction_status: string }[]>()
export function pmRefundRow(saleId: string, amount: number, action = 'Partial Refund') {
  const row = { payme_transaction_id: pmId('TRAN'), transaction_action: action, transaction_price: agorot(amount), transaction_status: 'refunded' }
  refundRows.set(saleId, [...(refundRows.get(saleId) || []), row])
  return row.payme_transaction_id
}

async function paymeApi(path: string, body: Record<string, any>): Promise<Response> {
  pm.calls.push({ path, body })
  if (body.seller_payme_id !== 'MPL-TEST') return no(251, 'מוכר לא נמצא') // the code the real address answers with
  const all = [...pp.subs.values()]
  const bySale = (sid: string) => all.find((s) => s.sale?.id === sid || s.charges.some((c) => c.id === sid))
  const bySub = (pid: string) => all.find((s) => s.payme?.id === pid)
  // The same failures the PayPal tests ask for, by what the call is about.
  const like =
    path === 'cancel-subscription' ? `POST /v1/billing/subscriptions/${bySub(body.sub_payme_id)?.id}/cancel`
      : path === 'refund-sale' ? `POST /v2/payments/captures/${body.payme_sale_id}/refund`
        : path.startsWith('get-') ? 'GET /v1/billing/subscriptions/x' : `POST payme/${path}`
  const f = pp.failures.find((x) => x.times > 0 && x.match.test(like))
  if (f) {
    f.times--
    return no(20000, 'General error')
  }
  const answer = paymeDo(path, body, all, bySale, bySub)
  const lost = pm.loseAnswer.findIndex((r) => r.test(path))
  if (lost >= 0) {
    pm.loseAnswer.splice(lost, 1)
    throw new TypeError('fetch failed')
  }
  return answer
}
function paymeDo(path: string, body: Record<string, any>, all: Sub[], bySale: (x: string) => Sub | undefined, bySub: (x: string) => Sub | undefined): Response {
  const ok = (o: object) => J(200, { status_code: 0, ...o })
  if (path === 'generate-sale') {
    if (!Number.isInteger(body.sale_price) || body.sale_price < 500) return no(352, 'price')
    if (body.buyer_key) return no(1, 'the sale must be paid in a separate call')
    const s: Sub = { id: body.transaction_id, plan_id: '', status: 'APPROVAL_PENDING', email: '', start_time: new Date().toISOString(), setupFee: 0, charges: [], sale: { id: pmId('SALE'), amount: body.sale_price / 100, state: 'initial' } }
    if (pp.subs.has(s.id)) s.id = `TWICE-${s.id}`
    pp.subs.set(s.id, s)
    return ok({ payme_sale_id: s.sale!.id })
  }
  if (path === 'pay-sale') {
    const s = bySale(body.payme_sale_id)
    if (!s?.sale) return no(1, 'no such sale')
    if (s.sale.state === 'paid') return no(305, 'completed')
    if (!body.meta_data_jwt) return no(1, 'charged without the bank check')
    if (body.buyer_key.startsWith('BUYER-SHOP')) return no(434, 'Master Merchant MID is not allowed')
    if (body.buyer_key.startsWith('BUYER-DECLINE')) {
      s.sale.state = 'failed'
      return no(20004, 'העסקה נדחתה על ידי חברת האשראי')
    }
    if (body.buyer_key.startsWith('BUYER-CHALLENGE')) {
      s.sale.state = 'challenge'
      return J(200, { status_code: 5, redirect_url: `https://bank.test/${s.id}` })
    }
    s.sale.state = 'paid'
    pmCharge(s, s.sale.amount, s.sale.id)
    return ok({ payme_sale_id: s.sale.id, sale_status: 'completed' })
  }
  if (path === 'generate-subscription') {
    const d = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(body.sub_start_date || '')
    if (!d) return no(374, 'date')
    if (+d[1] > 28) return no(375, 'day')
    const start = Date.parse(`${d[3]}-${d[2]}-${d[1]}T06:00:00Z`)
    if (start < Date.now()) return no(374, 'past')
    if (!Number.isInteger(body.sub_price) || body.sub_price < 500) return no(352, 'price')
    if (body.buyer_key.startsWith('BUYER-NOSUB')) return no(600, 'unknown card')
    let s = pp.subs.get(body.subscription_id)
    if (!s || s.payme) {
      s = { id: s ? `TWICE-${s.id}` : body.subscription_id, plan_id: '', status: '', email: '', start_time: '', setupFee: 0, charges: [] }
      pp.subs.set(s.id, s)
    }
    s.status = 'ACTIVE'
    s.start_time = new Date(start).toISOString()
    s.payme = { id: pmId('SUB'), code: ++pm.subCode, price: body.sub_price / 100, start: body.sub_start_date }
    return ok(subOut(s))
  }
  if (path === 'cancel-subscription') {
    const s = bySub(body.sub_payme_id)
    if (!s) return no(1, 'no such subscription')
    if (s.status !== 'ACTIVE') return no(305, 'canceled')
    s.status = 'CANCELLED'
    outbox.push({ event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: { id: s.id } })
    return ok({})
  }
  if (path === 'get-subscriptions') {
    const hit = all.filter((s) => s.payme && (body.sub_payme_id ? s.payme.id === body.sub_payme_id : s.id.replace('TWICE-', '') === body.subscription_id))
    return ok({ items_count: hit.length, items: hit.map(subOut) })
  }
  if (path === 'get-sales') {
    if (body.sale_type === 3) {
      const s = all.find((x) => x.payme?.code === body.sale_parent_code)
      return ok({ items: (s?.charges || []).filter((c) => c.id !== s!.sale?.id).map(saleOut) })
    }
    const s = all.find((x) => (body.transaction_id ? x.id === body.transaction_id : x.sale?.id === body.sale_payme_id))
    const c = s?.hideLastPayment ? undefined : s?.charges.find((x) => x.id === s.sale?.id)
    if (c) return ok({ items: [saleOut(c)] })
    return ok({ items: s?.sale?.state === 'failed' ? [{ ...saleOut({ id: s.sale.id, amount: s.sale.amount, time: new Date().toISOString(), status: 'failed' }), sale_error_text: 'declined' }] : [] })
  }
  if (path === 'get-transactions') {
    const c = bySale(body.sale_payme_id)?.charges.find((x) => x.id === body.sale_payme_id)
    return ok({ items: [...(c ? [{ payme_transaction_id: `T-${c.id}`, transaction_action: 'Debit', transaction_price: agorot(c.amount), transaction_status: 'validated' }] : []), ...(refundRows.get(body.sale_payme_id) || [])] })
  }
  if (path === 'refund-sale') {
    const s = bySale(body.payme_sale_id)
    const c = s?.charges.find((x) => x.id === body.payme_sale_id)
    if (!s || !c) return no(1, 'no such sale')
    const amount = body.sale_refund_amount / 100
    if (c.status === 'REFUNDED') return no(305, 'refunded')
    if (body.sale_refund_amount < 500 || amount > c.amount - c.refunded + 0.001) return no(352, 'amount')
    c.refunded = Math.round((c.refunded + amount) * 100) / 100
    c.status = c.refunded >= c.amount - 0.001 ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
    const rid = pmRefundRow(c.id, amount)
    outbox.push(refundEvent(s, c, rid, amount))
    return ok({ payme_transaction_id: rid })
  }
  return no(1, `no route ${path}`)
}
const subOut = (s: Sub) => ({
  sub_payme_id: s.payme!.id,
  sub_payme_code: s.payme!.code,
  sub_status: s.status === 'CANCELLED' ? 5 : s.payme!.failed ? 7 : 2,
  sub_price: agorot(s.payme!.price),
  sub_next_date: s.status === 'CANCELLED' ? null : ilStamp(s.start_time),
})

/* ── The pretend SUMIT ── (off, like the live site, unless a test turns it on) */
type SumitDoc = { DocumentID: number; DocumentNumber: number; Type: string; Description: string; ExternalReference?: string; amount: number; of?: number; email?: string; via?: string; draft: boolean }
export const sumit = {
  docs: [] as SumitDoc[],
  calls: [] as string[],
  /** what the next document calls do: refuse it, or make it and lose the answer */
  next: [] as ('refuse' | 'lose')[],
  async on(live = true) {
    Object.assign(process.env, { SUMIT_COMPANY_ID: '1', SUMIT_API_KEY: 'k', GMAIL_USER: 'us@test', GMAIL_APP_PASSWORD: 'x', ...(live ? { SUMIT_LIVE: 'true' } : {}) })
    await db.doc('appConfig/global').set({ receiptsEnabled: true }, { merge: true })
  },
}
function sumitApi(path: string, b: Record<string, any>): Response {
  sumit.calls.push(path)
  const make = (x: Omit<SumitDoc, 'DocumentID' | 'DocumentNumber'>) => {
    const plan = sumit.next.shift()
    if (plan === 'refuse') return J(200, { Status: 1, UserErrorMessage: 'פרטי העסק לא הוגדרו', Data: null })
    const n = sumit.docs.length + 1
    sumit.docs.push({ DocumentID: 9000 + n, DocumentNumber: n, ...x })
    if (plan === 'lose') throw new TypeError('fetch failed')
    return J(200, { Status: 0, Data: { DocumentID: 9000 + n, DocumentNumber: n, DocumentDownloadURL: `https://pay.sumit.co.il/doc/${n}` } })
  }
  if (path === 'list')
    return J(200, { Status: 0, Data: { HasNextPage: false, Documents: sumit.docs.map((d) => ({ ...d, DocumentDownloadURL: `https://pay.sumit.co.il/doc/${d.DocumentNumber}` })) } })
  if (path === 'cancel') {
    const o = sumit.docs.find((d) => d.DocumentID === b.DocumentID)
    if (!o || o.draft) return J(200, { Status: 1, UserErrorMessage: 'cannot cancel' })
    return make({ Type: `Credit${o.Type}`, Description: b.Description, amount: o.amount, of: o.DocumentID, draft: false })
  }
  return make({ Type: b.Details.Type, Description: b.Details.Description, ExternalReference: b.Details.ExternalReference, amount: b.Payments[0].Amount, of: b.OriginalDocumentID, email: b.Details.Customer.EmailAddress, via: b.Payments[0].Details_Other.Type, draft: b.Details.IsDraft })
}

const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input))
  if (url.hostname === 'api-m.sandbox.paypal.com') {
    const raw = typeof init?.body === 'string' ? init.body : ''
    let body = {}
    try { body = JSON.parse(raw) } catch { /* form body */ }
    return paypal(init?.method || 'GET', url.pathname + url.search, body, (init?.headers || {}) as Record<string, string>)
  }
  if (url.hostname === 'sandbox.payme.io') return paymeApi(url.pathname.replace('/api/', ''), JSON.parse(String(init?.body)))
  if (url.hostname === 'api.sumit.co.il') return sumitApi(url.pathname.split('/').at(-2)!, JSON.parse(String(init?.body)))
  if (url.hostname === 'pay.sumit.co.il') return new Response('%PDF-1.4 receipt', { headers: { 'Content-Type': 'application/pdf' } })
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

/** The panel's updates tab (api/admin/draft-release.ts). */
export const updates = async (body: object) => {
  process.env.ADMIN_EMAILS = ADMIN
  return call((await import('../../api/admin/draft-release.ts')).default, {}, body)
}
/** Entering a key in the app (api/keys/redeem.ts). */
export const redeem = async (key: string, uid: string, email: string) =>
  call((await import('../../api/keys/redeem.ts')).default, {}, { key, sessionToken: session(uid, email) })
export const api = (action: string, body: unknown = {}, headers: Record<string, string> = {}, query: object = {}) =>
  call(handler, { action, ...query }, PAYME && action === 'create-subscription' ? { card: card(), ...(body as object) } : body, headers)
/** What the page sends after PayMe's form took the card. By default the bank
 *  asks to confirm, and approve() is the customer doing that. */
export const card = (kind: 'OK' | 'CHALLENGE' | 'DECLINE' | 'NOSUB' | 'SHOP' = 'CHALLENGE', x: object = {}) => ({
  id: crypto.randomUUID(),
  token: `BUYER-${kind}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`,
  client: 'browser-description',
  name: 'Test Buyer',
  charge: 1e6,
  recurring: 1e6,
  ...x,
})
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
  if (PAYME) return paymeCallback(ev, sig)
  return api('webhook', ev, {
    'paypal-transmission-id': ev.id,
    'paypal-transmission-time': new Date().toISOString(),
    'paypal-cert-url': 'https://api.sandbox.paypal.com/cert',
    'paypal-auth-algo': 'SHA256withRSA',
    'paypal-transmission-sig': sig,
  })
}
/** PayMe only says "look again at this one"; the state itself is asked for. */
export const callbackKey = (subId: string) =>
  crypto.createHmac('sha256', process.env.RENEW_TOKEN_SECRET!).update(`payme-callback:${subId}`).digest('hex').slice(0, 40)
async function paymeCallback(ev: Ev, sig: string) {
  const r = ev.resource as { id: string; billing_agreement_id?: string }
  const subId = r.billing_agreement_id ?? r.id
  const s = pp.subs.get(subId)
  const tell = () => api('payme-callback', {}, {}, { id: subId, k: sig === 'good' ? callbackKey(subId) : 'x'.repeat(40) })
  if (s?.payme && ev.event_type.endsWith('PAYMENT.FAILED')) s.payme.failed = true
  if (s?.payme && ev.event_type.endsWith('SUSPENDED')) {
    // A week of failed attempts, and then PayMe cancels by itself.
    s.status = 'ACTIVE'
    s.payme.failed = true
    await tell()
    s.status = 'CANCELLED'
  }
  return tell()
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
  if (PAYME) {
    if (s.sale && s.sale.state !== 'paid') {
      s.sale.state = 'paid'
      pmCharge(s, s.sale.amount, s.sale.id)
    }
    const ev: Ev = { event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: subId } }
    outbox.push(ev)
    return [ev]
  }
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
export function renew(subId: string, amount?: number): Ev {
  const s = pp.subs.get(subId)!
  if (PAYME) {
    delete s.payme!.failed
    const c = pmCharge(s, amount ?? s.payme!.price)
    const ev = { ...saleEvent(s, c), id: `PM-${c.id}` }
    outbox.push(ev)
    return ev
  }
  const plan = pp.plans.get(s.plan_id)!
  const ev = charge(s, amount ?? Number(plan.billing_cycles.at(-1)!.pricing_scheme.fixed_price.value))
  outbox.push(ev)
  return ev
}
export function refundInDashboard(subId: string, amount?: number) {
  const s = pp.subs.get(subId)!
  const c = s.charges.at(-1)!
  const a = amount ?? c.amount - c.refunded
  c.refunded += a
  c.status = c.refunded >= c.amount - 0.001 ? 'REFUNDED' : 'PARTIALLY_REFUNDED'
  outbox.push(refundEvent(s, c, PAYME ? pmRefundRow(c.id, a) : id('REF'), a))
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
/** What the desktop app sends: a token of Google's sign-in (the emulator takes it unsigned). */
export const idToken = (uid: string, email: string, ago = 0) =>
  `${b64(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64(
    JSON.stringify({ sub: uid, user_id: uid, email, email_verified: true, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, iat: nowS() - ago, auth_time: nowS() - ago, exp: nowS() - ago + 3600, firebase: { sign_in_provider: 'password', identities: {} } }),
  )}.`
/** What the admin panel sends with every action (idToken + 2FA + passkey). */
export async function adminBody(extra: object) {
  await makeUser('admin-uid', ADMIN)
  const idToken = `${b64(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64(
    JSON.stringify({ sub: 'admin-uid', user_id: 'admin-uid', email: ADMIN, email_verified: true, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, iat: nowS(), auth_time: nowS(), exp: nowS() + 3600, firebase: { sign_in_provider: 'password', identities: {} } }),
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
    ...(k.paidThrough ? { paidThrough: back(k.paidThrough), paidThroughOf: back(k.paidThroughOf) } : {}),
    subscriptionStartedAt: back(k.subscriptionStartedAt) ?? null,
    ...(k.activationCharge ? { 'activationCharge.at': back(k.activationCharge.at) } : {}),
    ...(k.scheduledChange ? { 'scheduledChange.startAt': back(k.scheduledChange.startAt) } : {}),
    billingHistory: (k.billingHistory || []).map((b: { at: string }) => ({ ...b, at: back(b.at) })),
  })
  for (const d of (await db.collection('paymeSubs').get()).docs) {
    const x = d.data()
    await d.ref.update({ startAt: back(x.startAt), paidUntil: back(x.paidUntil), nextFrom: back(x.nextFrom), createdAt: back(x.createdAt), ...(x.paidAt ? { paidAt: back(x.paidAt) } : {}) })
  }
  for (const s of pp.subs.values()) {
    if (s.start_time) s.start_time = back(s.start_time)!
    for (const c of s.charges) c.time = back(c.time)!
  }
}

export async function resetWorld() {
  await realFetch(`http://127.0.0.1:8085/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' })
  pp.reset()
  outbox.length = 0
  telegrams.length = 0
  pm.calls.length = 0
  pm.loseAnswer.length = 0
  refundRows.clear()
  Object.assign(sumit, { docs: [], calls: [], next: [] })
  for (const k of ['SUMIT_COMPANY_ID', 'SUMIT_API_KEY', 'SUMIT_LIVE', 'GMAIL_USER', 'GMAIL_APP_PASSWORD']) delete process.env[k]
  mails.length = 0
  mailDown.times = 0
  const t = (m: number, y: number) => ({ priceMonthly: m, priceMonthlySale: 0, priceYearly: y, priceYearlySale: 0 })
  await db.doc('appConfig/tiers').set({
    tiers: { free: t(0, 0), basic: t(29.9, 299), pro: t(49.9, 499), ultra: t(89.9, 899) },
    pricesIncludeVat: true,
    vatPercent: 18,
    cancelFeePct: 10,
    ...(PAYME ? { paymentProvider: 'payme' } : {}),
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
