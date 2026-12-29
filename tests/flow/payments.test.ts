// Every payment state a customer can get into, run through the real
// api/paypal.ts against the local emulators and a pretend PayPal (world.ts).
//   firebase emulators:start --only firestore,auth --project demo-frameline   (in tests/flow)
//   npm run test:payments      as PayPal customers
//   npm run test:payme         the same as PayMe customers, plus PayMe's own (payme.test.ts)
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
const w = await import('./world.ts')
const { PAYME, api, approve, buy, daysPass, db, deliver, flush, keys, ledger, onlyKey, outbox, pp, renew, renewToken, session, telegrams, DAY } = w

const log = console.error
const quiet = process.env.VERBOSE ? log : () => {}
console.error = console.warn = quiet as typeof console.error
beforeEach(w.resetWorld)
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

const daysLeft = (iso: string) => (Date.parse(iso) - Date.now()) / DAY
/** PayMe charges on days 1–28 only, so a period may run up to 3 days longer
 *  (never shorter) — and to the end of the day. */
const near = (a: number, b: number, tol: number, what: string) => assert.ok(a - b >= -tol && a - b <= tol + (PAYME && what.startsWith('days') ? 3 : 0), `${what}: ${a}, expected about ${b}`)
const billedOnce = () => assert.equal(pp.live().length, 1, `the customer must be billed by exactly one subscription, found ${pp.live().length}`)
const income = async () => Math.round((await ledger()).reduce((s, l) => s + l.amount - (l.refundedAmount || 0), 0) * 100) / 100
const received = () => Math.round([...pp.subs.values()].flatMap((s) => s.charges).reduce((s, c) => s + c.amount - c.refunded, 0) * 100) / 100
/** What we recorded as income is exactly what PayPal holds. */
const booksMatch = async () => assert.equal(await income(), received(), 'income ledger must equal the money PayPal holds')
const change = (key: string, tier: string, plan: 'monthly' | 'yearly' = 'monthly', uid = 'u1') =>
  api('create-subscription', { plan, tier, renewToken: renewToken(uid, key) })
async function changed(key: string, tier: string, plan: 'monthly' | 'yearly' = 'monthly') {
  const r = await change(key, tier, plan)
  assert.equal(r.status, 200, r.json?.error)
  approve(r.json.subscriptionId)
  assert.equal((await flush()).length, 0, 'webhooks accepted')
  return r.json.subscriptionId as string
}
const cancel = (sub: string, extra: object = {}, uid = 'u1', email = 'buyer@gmail.com') =>
  api('cancel', { token: session(uid, email, [sub]), subscriptionId: sub, ...extra })

async function cancelAtPaypal(sub: string) {
  pp.subs.get(sub)!.status = 'CANCELLED'
  outbox.push({ event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: { id: sub } })
  await flush()
}

/* ── Buying ── */
for (const tier of ['basic', 'pro', 'ultra'])
  for (const plan of ['monthly', 'yearly'] as const)
    test(`buy: ${tier} ${plan}`, async () => {
      await buy({ tier, plan })
      const k = await onlyKey()
      const price = { basic: [29.9, 299], pro: [49.9, 499], ultra: [89.9, 899] }[tier]![plan === 'monthly' ? 0 : 1]
      assert.equal(k.tier, tier)
      assert.equal(k.subscriptionPrice, price)
      near(daysLeft(k.expiresAt), plan === 'monthly' ? 30 : 365, 1.6, 'days of access')
      assert.equal((await ledger()).length, 1)
      billedOnce()
      await booksMatch()
    })
test('buy: the payment notice arrives before the activation notice', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  approve(r.json.subscriptionId, 'sale-first')
  await flush()
  near(daysLeft((await onlyKey()).expiresAt), 30, 1.6, 'days of access')
  assert.equal((await ledger()).length, 1)
  assert.ok((await ledger())[0].fee > 0, 'PayPal fee kept')
})
test('buy: signed in — the key is attached to the account', async () => {
  await buy({ uid: 'u1' })
  assert.equal((await onlyKey()).redeemedBy, 'u1')
})
test('buy: a price sent by the browser is ignored', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'ultra', email: 'buyer@gmail.com', price: 1, amount: 1, lockedPrice: 1 })
  approve(r.json.subscriptionId)
  await flush()
  assert.equal(received(), 89.9)
})
test('buy: PayPal window closed without paying — no key', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  outbox.push({ event_type: 'BILLING.SUBSCRIPTION.CREATED', resource: { id: r.json.subscriptionId } })
  outbox.push({ event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: r.json.subscriptionId } })
  await flush()
  assert.equal((await keys()).length, 0)
})
test('buy: a forged notice is refused', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  const [ev] = approve(r.json.subscriptionId)
  assert.equal((await deliver(ev, 'bad')).status, 401)
  assert.equal((await keys()).length, 0)
})
test('buy: the same notice delivered twice', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  const evs = approve(r.json.subscriptionId)
  outbox.length = 0
  for (const e of [...evs, ...evs]) await deliver(e)
  near(daysLeft((await onlyKey()).expiresAt), 30, 1.6, 'days of access')
  await booksMatch()
})
test('buy: two activation notices at the same moment make one key', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  approve(r.json.subscriptionId)
  outbox.length = 0
  const ev = () => ({ event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: r.json.subscriptionId } })
  await Promise.all([deliver(ev()), deliver(ev()), deliver(ev())])
  assert.equal((await keys()).length, 1)
  assert.equal((await ledger()).length, 1)
})
test('buy: PayPal is briefly down while we create the key — the customer still gets it', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  approve(r.json.subscriptionId)
  pp.fail(/GET \/v1\/billing\/(subscriptions|plans)\//, 1, 503)
  await flush()
  assert.equal((await keys()).length, 1, 'paid and got no key')
  await booksMatch()
})
test('buy: a tier without a price is refused', async () => {
  await db.doc('appConfig/tiers').update({ 'tiers.ultra.priceMonthly': 0 })
  const r = await api('create-subscription', { plan: 'monthly', tier: 'ultra', email: 'buyer@gmail.com' })
  assert.equal(r.status, 400)
  assert.equal(pp.subs.size, 0)
})
test('buy: a signed-in customer who already pays buys again — never billed twice', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com', sessionToken: session('u1', 'buyer@gmail.com') })
  if (r.status === 200) { approve(r.json.subscriptionId); await flush() }
  billedOnce()
})
test('buy: a customer who already pays buys as a guest with the same address — never billed twice', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  assert.equal(r.status, 409)
  billedOnce()
})
test('buy: a gift bought earlier for someone else does not block a purchase', async () => {
  await buy()
  await db.doc(`productKeys/${(await onlyKey()).id}`).update({ redeemedBy: 'friend', redeemedByEmail: 'friend@gmail.com' })
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com' })
  assert.equal(r.status, 200, r.json?.error)
})
test('buy: two checkout windows of a new customer, both paid — the owner is not the only one who can stop it', async () => {
  const body = { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com', sessionToken: session('u1', 'buyer@gmail.com') }
  const a = await api('create-subscription', body)
  const b = await api('create-subscription', body)
  approve(a.json.subscriptionId)
  approve(b.json.subscriptionId)
  await flush()
  billedOnce()
  await booksMatch()
})
test('buy: a customer whose subscription ended may simply buy again', async () => {
  const s = await buy({ uid: 'u1' })
  await cancel(s)
  await flush()
  await buy({ uid: 'u1' })
  billedOnce()
  await booksMatch()
})

test('enter a key: a guest purchase is attached to the account', async () => {
  await buy()
  const k = await onlyKey()
  const r = await w.redeem(k.id, 'u1', 'buyer@gmail.com')
  assert.equal(r.status, 200, r.json?.error)
  assert.equal((await onlyKey()).redeemedBy, 'u1')
  assert.equal((await w.redeem(k.id, 'u2', 'other@gmail.com')).status, 400)
})
test('enter a second key in an account that pays: refused until the first is cancelled', async () => {
  const s = await buy({ uid: 'u1' })
  const other = await buy({ email: 'second@gmail.com' })
  const second = (await keys()).find((k: any) => k.subscriptionId === other)!
  assert.equal((await w.redeem(second.id, 'u1', 'buyer@gmail.com')).status, 409)
  await cancel(s)
  await flush()
  assert.equal((await w.redeem(second.id, 'u1', 'buyer@gmail.com')).status, 200)
  billedOnce()
})

/* ── Renewing ── */
test('renew: monthly charge adds a month, once, even when the notice repeats', async () => {
  const s = await buy()
  await daysPass((await onlyKey()).id, 30)
  const ev = renew(s)
  await flush()
  await deliver(ev)
  near(daysLeft((await onlyKey()).expiresAt), 31, 2, 'days of access')
  assert.equal((await ledger()).length, 2)
  await booksMatch()
})
test('renew: a notice that was handled but not marked as handled does not add a second month', async () => {
  const s = await buy()
  await daysPass((await onlyKey()).id, 30)
  const ev = renew(s)
  await flush()
  const before = (await onlyKey()).expiresAt
  await db.doc(`paypalEvents/${ev.id}`).update({ processed: false })
  await deliver(ev)
  assert.equal((await onlyKey()).expiresAt, before)
  await booksMatch()
})
test('renew: the same notice twice at the same moment adds one month', async () => {
  const s = await buy()
  await daysPass((await onlyKey()).id, 30)
  const ev = renew(s)
  outbox.length = 0
  ev.id = 'WH-SAME'
  await Promise.all([deliver(ev), deliver(ev)])
  near(daysLeft((await onlyKey()).expiresAt), 31, 2, 'days of access')
  await booksMatch()
})
test('renew: a yearly charge adds a year', async () => {
  const s = await buy({ plan: 'yearly' })
  await daysPass((await onlyKey()).id, 365)
  renew(s)
  await flush()
  near(daysLeft((await onlyKey()).expiresAt), 365, 2, 'days of access')
  await booksMatch()
})
test('renew: a price change by the admin never touches an existing subscriber', async () => {
  const s = await buy()
  await db.doc('appConfig/tiers').update({ 'tiers.pro.priceMonthly': 79.9 })
  await daysPass((await onlyKey()).id, 30)
  renew(s)
  await flush()
  near(daysLeft((await onlyKey()).expiresAt), 31, 2, 'days of access')
  assert.equal(received(), 99.8)
})
test('renew: a charge of the wrong amount is not accepted silently', async () => {
  const s = await buy()
  await daysPass((await onlyKey()).id, 30)
  renew(s, 1)
  const before = (await onlyKey()).expiresAt
  await flush()
  assert.equal((await onlyKey()).expiresAt, before)
  assert.ok(telegrams.some((t) => t.includes('🔴')))
})
test('renew: by link after the access ended', async () => {
  const s = await buy({ uid: 'u1' })
  const k = await onlyKey()
  pp.subs.get(s)!.status = 'CANCELLED'
  await daysPass(k.id, 45)
  await buy({ renewToken: renewToken('u1', k.id) })
  near(daysLeft((await onlyKey()).expiresAt), 30, 1.6, 'days of access')
  billedOnce()
  await booksMatch()
})
test('renew: early, by link — the days left are kept and the old subscription stops', async () => {
  await buy({ uid: 'u1' })
  const k = await onlyKey()
  await daysPass(k.id, 20)
  await buy({ renewToken: renewToken('u1', k.id) })
  near(daysLeft((await onlyKey()).expiresAt), 41, 2, 'days of access')
  billedOnce()
  await booksMatch()
})
for (const [name, tok] of [['expired', () => renewToken('u1', 'K', -10)], ['broken', () => 'aa.bb.cc']] as const)
  test(`renew: an ${name} link is refused, not turned into a new purchase`, async () => {
    const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com', renewToken: tok() })
    assert.ok(r.status >= 400, 'a second key at full price was offered')
    assert.equal(pp.subs.size, 0)
  })
test('renew: a link to a key that no longer exists is refused', async () => {
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com', renewToken: renewToken('u1', 'GONE-GONE-GONE-GONE') })
  assert.ok(r.status >= 400)
})

/* ── Changing plans ── */
test('upgrade: pays only the difference for the days left, gets the tier now', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  await daysPass(k.id, 15)
  const exp = (await onlyKey()).expiresAt
  // at the end of a month PayMe renews on the 1st: those days are a gift, not paid time
  const before = await onlyKey()
  const paid = before.paidThrough ?? exp
  const s = await changed(k.id, 'pro')
  const now = await onlyKey()
  assert.equal(now.tier, 'pro')
  near(daysLeft(now.expiresAt), daysLeft(exp), 0.01, 'days of access')
  near(pp.subs.get(s)!.charges[0].amount, 20 * (daysLeft(paid) / 30.4), 1, 'charged now')
  billedOnce()
  await booksMatch()
  await daysPass(k.id, 16)
  renew(s)
  await flush()
  near(daysLeft((await onlyKey()).expiresAt), 30, 2, 'days after the first full charge')
  assert.equal((await onlyKey()).tier, 'pro')
  await booksMatch()
})
test('upgrade: the difference is not visible at PayPal yet — the customer still gets the tier', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  const r = await change(k.id, 'pro')
  approve(r.json.subscriptionId)
  const sub = pp.subs.get(r.json.subscriptionId)!
  sub.hideLastPayment = true
  const evs = outbox.splice(0)
  const first = await deliver(evs[0])
  sub.hideLastPayment = false
  if (first.status >= 300) outbox.push(evs[0])
  outbox.push(...evs.slice(1))
  await flush()
  assert.equal((await onlyKey()).tier, 'pro', 'paid the difference and was not upgraded')
  billedOnce()
  await booksMatch()
})
test('upgrade: the difference really was not paid — no upgrade', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  const r = await change(k.id, 'pro')
  const sub = pp.subs.get(r.json.subscriptionId)!
  sub.status = 'ACTIVE'
  outbox.push({ event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: sub.id } })
  await flush()
  assert.equal((await onlyKey()).tier, 'basic')
  // PayMe can't report an unpaid purchase as active, so there is nothing to tell.
  assert.ok(PAYME || telegrams.filter((t) => t.includes('🔴')).length >= 1, 'the owner is told')
  assert.ok(telegrams.filter((t) => t.includes('🔴')).length <= 1, `told once, not on every retry (${telegrams.length})`)
})
test('downgrade: keeps the paid tier to the end, then switches', async () => {
  await buy({ uid: 'u1', tier: 'ultra' })
  const k = await onlyKey()
  const s = await changed(k.id, 'basic')
  assert.equal((await onlyKey()).tier, 'ultra')
  assert.equal((await onlyKey()).subscriptionStatus, 'active')
  assert.equal(received(), 89.9)
  billedOnce()
  await daysPass(k.id, 31)
  renew(s)
  await flush()
  const n = await onlyKey()
  assert.equal(n.tier, 'basic')
  assert.equal(n.subscriptionId, s)
  near(daysLeft(n.expiresAt), 30, 2, 'days of access')
  await booksMatch()
})
test('monthly to yearly: the month is used up first, then a year', async () => {
  await buy({ uid: 'u1' })
  const k = await onlyKey()
  const s = await changed(k.id, 'ultra', 'yearly')
  assert.equal((await onlyKey()).tier, 'pro')
  await daysPass(k.id, 31)
  renew(s)
  await flush()
  const n = await onlyKey()
  assert.equal(n.tier, 'ultra')
  assert.equal(n.planDays, 365)
  near(daysLeft(n.expiresAt), 365, 2, 'days of access')
  billedOnce()
  await booksMatch()
})
test('a planned change, then an upgrade — the planned one stops', async () => {
  await buy({ uid: 'u1', tier: 'pro' })
  const k = await onlyKey()
  await changed(k.id, 'basic')
  await changed(k.id, 'ultra')
  assert.equal((await onlyKey()).tier, 'ultra')
  billedOnce()
  await booksMatch()
})
test('a planned change, then another planned change — only the last stays', async () => {
  await buy({ uid: 'u1', tier: 'ultra' })
  const k = await onlyKey()
  await changed(k.id, 'pro')
  const s = await changed(k.id, 'basic')
  assert.equal((await onlyKey()).scheduledChange.subscriptionId, s)
  billedOnce()
})
test('a planned change, then an early renewal of the current plan — billed once', async () => {
  await buy({ uid: 'u1', tier: 'pro' })
  const k = await onlyKey()
  await changed(k.id, 'basic')
  await changed(k.id, 'pro')
  billedOnce()
})
test('two checkout windows for the same upgrade, both approved — billed by one', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  const a = await change(k.id, 'pro')
  const b = await change(k.id, 'pro')
  approve(a.json.subscriptionId)
  approve(b.json.subscriptionId)
  await flush()
  billedOnce()
  assert.equal((await onlyKey()).tier, 'pro')
  near(daysLeft((await onlyKey()).expiresAt), 31, 1.6, 'days of access')
})
test('plan change: PayPal fails once when we stop the old subscription — it still stops', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  pp.fail(/POST .*\/cancel/, 1, 500)
  await changed(k.id, 'pro').catch(() => {})
  billedOnce()
  assert.equal((await onlyKey()).tier, 'pro')
  await booksMatch()
})
test('plan change: PayPal keeps refusing to stop the old subscription — the owner is told', async () => {
  const old = await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  pp.fail(/POST .*\/cancel/, 99, 500)
  const r = await change(k.id, 'pro')
  approve(r.json.subscriptionId)
  await flush()
  assert.equal((await onlyKey()).tier, 'pro', 'the customer is not punished for it')
  assert.ok(telegrams.some((t) => t.includes(old)), 'nobody was told that the old subscription keeps billing')
})
test('a charge on a subscription that belongs to no key — the owner is told', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const old = pp.live()[0].id
  await db.doc(`productKeys/${(await onlyKey()).id}`).delete()
  await db.doc(`pendingSubscriptions/${old}`).update({ createdAt: new Date(Date.now() - 40 * DAY).toISOString() })
  telegrams.length = 0
  renew(old)
  await flush()
  assert.ok(telegrams.some((t) => t.includes(old)))
})

/* ── Cancelling and refunds ── */
test('cancel: first 14 days — money back minus the fee, access ends, billing stops', async () => {
  const s = await buy({ uid: 'u1' })
  const p = await api('cancel-preview', { token: session('u1', 'buyer@gmail.com', [s]), subscriptionId: s })
  const r = await cancel(s, { expectedRefund: p.json.terms.refund })
  assert.equal(r.json.refundStatus, 'done')
  near(r.json.refunded, 49.9 * 0.95, 0.02, 'refund')
  await flush()
  const k = await onlyKey()
  assert.equal(k.subscriptionStatus, 'cancelled')
  assert.ok(daysLeft(k.expiresAt) <= 0)
  assert.equal(pp.live().length, 0)
  await booksMatch()
})
test('cancel: monthly after 20 days — no refund, access to the end of the month', async () => {
  const s = await buy({ uid: 'u1' })
  await daysPass((await onlyKey()).id, 20)
  const r = await cancel(s)
  assert.equal(r.json.refunded, 0)
  await flush()
  near(daysLeft((await onlyKey()).expiresAt), 11, 1.6, 'days of access')
  assert.equal(pp.live().length, 0)
})
test('cancel: yearly after about 3 months — the unused part comes back', async () => {
  const s = await buy({ uid: 'u1', plan: 'yearly' })
  await daysPass((await onlyKey()).id, 80)
  const r = await cancel(s)
  assert.equal(r.json.refundStatus, 'done')
  near(r.json.refunded, 499 - 3 * 49.9 - 4.99, 0.02, 'refund')
  await flush()
  await booksMatch()
  assert.equal(pp.live().length, 0)
})
test('cancel: a double click refunds once', async () => {
  const s = await buy({ uid: 'u1' })
  await Promise.all([cancel(s), cancel(s), cancel(s)])
  await cancel(s)
  await flush()
  near(received(), 49.9 * 0.05, 0.02, 'what stays with us')
  await booksMatch()
})
test('cancel: PayPal refuses to cancel — nothing changes and the customer may retry', async () => {
  const s = await buy({ uid: 'u1' })
  pp.fail(/\/cancel/, 1, 500)
  assert.equal((await cancel(s)).status, 502)
  assert.equal((await onlyKey()).subscriptionStatus, 'active')
  assert.equal(received(), 49.9)
  assert.equal((await cancel(s)).status, 200)
  assert.equal(pp.live().length, 0)
})
test('cancel: the refund fails — cancelled, and the owner knows what is owed', async () => {
  const s = await buy({ uid: 'u1' })
  pp.fail(/\/refund/, 9, 500)
  const r = await cancel(s)
  assert.equal(r.json.refundStatus, 'manual')
  assert.ok((await onlyKey()).refundPending)
  assert.ok(telegrams.some((t) => t.includes('החזר ידני')))
  assert.equal(pp.live().length, 0)
})
test('cancel: a payment only the old PayPal address knows is refunded too', async () => {
  const s = await buy({ uid: 'u1' })
  pp.v1Only = true
  assert.equal((await cancel(s)).json.refundStatus, 'done')
  await flush()
  await booksMatch()
})
test('cancel: the amount changed since it was shown — asks again', async () => {
  const s = await buy({ uid: 'u1' })
  const r = await cancel(s, { expectedRefund: 10 })
  assert.equal(r.status, 409)
  assert.ok(r.json.changed)
  billedOnce()
})
test('cancel: while a plan change waits — both subscriptions stop', async () => {
  const s = await buy({ uid: 'u1', tier: 'pro' })
  await daysPass((await onlyKey()).id, 20)
  await changed((await onlyKey()).id, 'basic')
  assert.equal((await cancel(s)).status, 200)
  await flush()
  assert.equal(pp.live().length, 0)
  assert.equal((await onlyKey()).subscriptionStatus, 'cancelled')
})
test('cancel: while a plan change waits, and PayPal is down — not reported as cancelled', async () => {
  const s = await buy({ uid: 'u1', tier: 'pro' })
  await changed((await onlyKey()).id, 'basic')
  pp.fail(/\/cancel/, 1, 500)
  assert.equal((await cancel(s)).status, 502)
  assert.equal((await onlyKey()).subscriptionStatus, 'active')
  assert.equal((await cancel(s)).status, 200)
  assert.equal(pp.live().length, 0)
})
test('cancel: after an upgrade', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const s = await changed((await onlyKey()).id, 'pro')
  assert.equal((await cancel(s)).status, 200)
  await flush()
  assert.equal(pp.live().length, 0)
  await booksMatch()
})
test('cancel: someone else’s subscription is refused', async () => {
  const s = await buy({ uid: 'u1' })
  assert.equal((await cancel(s, {}, 'u2', 'other@gmail.com')).status, 403)
  assert.equal((await api('cancel', { token: session('u2', 'other@gmail.com'), subscriptionId: s })).status, 403)
  billedOnce()
})
test('cancel: inside PayPal — access to the end, and the owner knows about the refund owed', async () => {
  const s = await buy({ uid: 'u1' })
  pp.subs.get(s)!.status = 'CANCELLED'
  outbox.push({ event_type: 'BILLING.SUBSCRIPTION.CANCELLED', resource: { id: s } })
  await flush()
  const k = await onlyKey()
  assert.equal(k.subscriptionStatus, 'cancelled')
  assert.ok(daysLeft(k.expiresAt) > 29)
  assert.ok(k.refundPending)
  assert.ok(telegrams.some((t) => t.includes(PAYME ? 'בוטל ישירות בפיימי' : 'בוטל ישירות בפייפאל')))
})
for (const partial of [true, false])
  test(`refund made in PayPal's own site (${partial ? 'part' : 'all'}) — recorded, owner told`, async () => {
    const s = await buy({ uid: 'u1' })
    telegrams.length = 0
    w.refundInDashboard(s, partial ? 10 : undefined)
    await flush()
    await booksMatch()
    assert.equal(telegrams.length, 1)
  })
test('cancel then return: the customer renews the same key', async () => {
  const s = await buy({ uid: 'u1' })
  await daysPass((await onlyKey()).id, 20)
  await cancel(s)
  await flush()
  await changed((await onlyKey()).id, 'pro')
  const k = await onlyKey()
  assert.equal(k.subscriptionStatus, 'active')
  billedOnce()
  await booksMatch()
})

/* ── A card that fails ── */
test('failed charge: marked, then a later success clears it', async () => {
  const s = await buy()
  const id = (await onlyKey()).id
  await daysPass(id, 31)
  outbox.push({ event_type: 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', resource: { id: s } })
  await flush()
  assert.equal((await onlyKey()).paymentFailureCount, 1)
  assert.ok(telegrams.some((t) => t.includes('חיוב נכשל')))
  renew(s)
  await flush()
  const k = await onlyKey()
  assert.equal(k.paymentFailureCount, 0)
  assert.equal(k.subscriptionStatus, 'active')
  near(daysLeft(k.expiresAt), 31, 2, 'days of access')
})
test('failed charges: PayPal suspends — past due, and paying again fixes it', async () => {
  const s = await buy({ uid: 'u1' })
  const id = (await onlyKey()).id
  await daysPass(id, 35)
  pp.subs.get(s)!.status = 'SUSPENDED'
  outbox.push({ event_type: 'BILLING.SUBSCRIPTION.SUSPENDED', resource: { id: s } })
  await flush()
  assert.equal((await onlyKey()).subscriptionStatus, 'past_due')
  await changed(id, 'pro')
  assert.equal((await onlyKey()).subscriptionStatus, 'active')
  billedOnce()
})

/* ── Coupons ── */
const coupon = (code: string, x: object = {}) => db.doc(`coupons/${code}`).set({ random: true, active: true, pct: 50, duration: 'forever', plans: 'both', usedCount: 0, ...x })
test('coupon forever: every charge is discounted', async () => {
  await coupon('HALF')
  const s = await buy({ coupon: 'half' })
  await daysPass((await onlyKey()).id, 30)
  renew(s)
  await flush()
  assert.equal(received(), 50) // two charges of 25: coupon prices are whole shekels
  near(daysLeft((await onlyKey()).expiresAt), 31, 2, 'days of access')
  assert.equal((await db.doc('coupons/HALF').get()).data()!.usedCount, 1)
  await booksMatch()
})
test('coupon first period: discounted once, then the full price', async () => {
  await coupon('START', { duration: 'first' })
  const s = await buy({ coupon: 'START' })
  assert.equal(received(), 25)
  await daysPass((await onlyKey()).id, 30)
  renew(s)
  await flush()
  near(received(), 25 + 49.9, 0.02, 'after the full charge')
  near(daysLeft((await onlyKey()).expiresAt), 31, 2, 'days of access')
  await booksMatch()
})
test('coupon first period: the payment notice arrives first', async () => {
  await coupon('START', { duration: 'first' })
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com', coupon: 'START' })
  approve(r.json.subscriptionId, 'sale-first')
  await flush()
  near(daysLeft((await onlyKey()).expiresAt), 30, 1.6, 'days of access')
  await booksMatch()
})
for (const [name, x] of Object.entries({ off: { active: false }, expired: { expiresAt: Date.now() - DAY }, 'used up': { maxUses: 2, usedCount: 2 }, 'wrong plan': { plans: 'yearly' } }))
  test(`coupon refused: ${name}`, async () => {
    await coupon('NO', x)
    const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com', coupon: 'NO' })
    assert.equal(r.status, 400)
    assert.equal(pp.subs.size, 0)
  })
test('coupon: the same address cannot use it twice', async () => {
  await coupon('HALF')
  await buy({ coupon: 'HALF' })
  await cancelAtPaypal((await onlyKey()).subscriptionId)
  const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: 'buyer@gmail.com', coupon: 'HALF' })
  assert.equal(r.status, 400)
  assert.equal(pp.live().length, 0)
})
test('coupon forever: carries over to an upgrade', async () => {
  await coupon('HALF')
  await buy({ uid: 'u1', tier: 'basic', coupon: 'HALF' })
  await changed((await onlyKey()).id, 'pro')
  assert.equal((await onlyKey()).subscriptionPrice, 25)
  await booksMatch()
})

/* ── What the owner does from the panel ── */
const admin = async (action: string, extra: object) => api(action, await w.adminBody(extra))
test('admin: panel actions need the admin', async () => {
  const s = await buy()
  for (const a of ['admin-refund-subscription', 'admin-cancel-subscription', 'admin-delete-key', 'admin-grant-pro'])
    assert.equal((await api(a, { subscriptionId: s, keyId: 'x' })).status, 403, a)
})
test('admin refund: money back, billing stops, recorded once', async () => {
  const s = await buy({ uid: 'u1' })
  const r = await admin('admin-refund-subscription', { subscriptionId: s })
  assert.equal(r.status, 200, r.json?.error)
  await flush()
  assert.equal(received(), 0)
  assert.equal(pp.live().length, 0)
  await booksMatch()
})
test('admin refund: part of the amount, double click — one refund', async () => {
  const s = await buy({ uid: 'u1' })
  const body = await w.adminBody({ subscriptionId: s, amount: 10 })
  await Promise.all([api('admin-refund-subscription', body), api('admin-refund-subscription', body)])
  await flush()
  near(received(), 39.9, 0.02, 'what stays with us')
  await booksMatch()
})
test('admin refund: a payment only the old PayPal address knows', async () => {
  const s = await buy({ uid: 'u1' })
  pp.v1Only = true
  const r = await admin('admin-refund-subscription', { subscriptionId: s })
  assert.equal(r.status, 200, r.json?.error)
  await flush()
  await booksMatch()
})
test('admin refund: pressed again later — never refunds the month before', async () => {
  const s = await buy({ uid: 'u1' })
  await daysPass((await onlyKey()).id, 30)
  renew(s)
  await flush()
  await admin('admin-refund-subscription', { subscriptionId: s })
  assert.equal((await admin('admin-refund-subscription', { subscriptionId: s })).status, 409)
  await flush()
  assert.equal(received(), 49.9)
  await booksMatch()
})
test('admin grants a gift to a paying account: refused, the paid key stays', async () => {
  await w.makeUser('u1', 'buyer@gmail.com')
  await buy({ uid: 'u1' })
  assert.equal((await admin('admin-grant-pro', { targetEmail: 'buyer@gmail.com', days: 30 })).status, 409)
  assert.equal((await onlyKey()).redeemedBy, 'u1')
})
test('admin action while PayPal is down: refused, nothing changes', async () => {
  await w.makeUser('u1', 'buyer@gmail.com')
  await buy({ uid: 'u1' })
  pp.fail(/\/cancel/, 99, 500)
  const keyId = (await onlyKey()).id
  assert.equal((await admin('admin-delete-key', { keyId })).status, 502)
  assert.equal((await admin('admin-set-user-subscription', { uid: 'u1', subscription: 'free' })).status, 502)
  assert.equal((await onlyKey()).redeemedBy, 'u1')
})
test('admin refund: PayPal refuses to stop the billing — not reported as stopped', async () => {
  const s = await buy({ uid: 'u1' })
  pp.fail(/\/cancel/, 9, 500)
  await admin('admin-refund-subscription', { subscriptionId: s })
  await flush()
  if (pp.live().length) {
    assert.notEqual((await onlyKey()).subscriptionStatus, 'cancelled', 'shown as cancelled while PayPal keeps charging')
    assert.ok(telegrams.some((t) => t.includes(s)), 'the owner is told')
  }
})
test('admin cancel: billing stops, access to the end', async () => {
  const s = await buy({ uid: 'u1' })
  assert.equal((await admin('admin-cancel-subscription', { subscriptionId: s })).status, 200)
  await flush()
  assert.equal(pp.live().length, 0)
  assert.ok(daysLeft((await onlyKey()).expiresAt) > 29)
})
test('admin deletes a key: PayPal stops charging', async () => {
  await buy({ uid: 'u1' })
  await admin('admin-delete-key', { keyId: (await onlyKey()).id })
  assert.equal(pp.live().length, 0, 'the customer keeps paying for a deleted key')
})
for (const [name, status] of [['paying', 'ACTIVE'], ['with a failed card', 'SUSPENDED']])
  test(`admin deletes an account ${name}: PayPal stops charging`, async () => {
    await w.makeUser('u1', 'buyer@gmail.com')
    const s = await buy({ uid: 'u1' })
    if (status === 'SUSPENDED') {
      pp.subs.get(s)!.status = status
      outbox.push({ event_type: 'BILLING.SUBSCRIPTION.SUSPENDED', resource: { id: s } })
      await flush()
    }
    const r = await admin('admin-delete-user', { uid: 'u1', email: 'buyer@gmail.com', confirm: 'buyer@gmail.com' })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(pp.live().length, 0)
  })
test('admin deletes an account whose key was never entered in the app: PayPal stops charging', async () => {
  await w.makeUser('u1', 'buyer@gmail.com')
  await buy()
  await admin('admin-delete-user', { uid: 'u1', email: 'buyer@gmail.com', confirm: 'buyer@gmail.com' })
  assert.equal(pp.live().length, 0)
})
test('admin sets a paying account to free: PayPal stops charging', async () => {
  await w.makeUser('u1', 'buyer@gmail.com')
  await buy({ uid: 'u1' })
  assert.equal((await admin('admin-set-user-subscription', { uid: 'u1', subscription: 'free' })).status, 200)
  assert.equal(pp.live().length, 0, 'the customer keeps paying and has no access')
})

/* ── Getting the higher plan for less than it costs ── */
test('months of Basic bought ahead, then an upgrade: the difference is paid for all of them', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  for (let i = 0; i < 3; i++) await buy({ tier: 'basic', renewToken: renewToken('u1', k.id) })
  const total = async () => (await ledger()).reduce((s, x) => s + x.amount, 0)
  const before = await total()
  await buy({ tier: 'ultra', renewToken: renewToken('u1', k.id) })
  const paid = (await total()) - before
  assert.ok(paid > 225 && paid < 250, `paid ${paid} for four months of a 60 difference`)
  assert.equal((await onlyKey()).tier, 'ultra')
})
test('an upgrade approved after a year of Basic was added: the year is not turned into Ultra', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  await daysPass(k.id, 24)
  const up = await api('create-subscription', { plan: 'monthly', tier: 'ultra', renewToken: renewToken('u1', k.id) })
  assert.ok(up.json.ok, up.json.error)
  await buy({ tier: 'basic', plan: 'yearly', renewToken: renewToken('u1', k.id) })
  approve(up.json.subscriptionId)
  await flush()
  const now = await onlyKey()
  assert.equal(now.tier, 'ultra')
  const left = (Date.parse(now.expiresAt) - Date.now()) / DAY
  assert.ok(left > 90 && left < 125, `${left} days of Ultra`)
})
