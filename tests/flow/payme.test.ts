// What only happens with PayMe: a card typed on our page, the bank's check,
// answers that get lost, notices that never come, dates PayMe won't take.
//   npm run test:payme
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
process.env.PAYMENTS = 'payme'
const w = await import('./world.ts')
const { api, approve, buy, card, callbackKey, daysPass, db, flush, keys, ledger, onlyKey, outbox, pm, pp, renew, renewToken, session, telegrams, DAY } = w

const quiet = process.env.VERBOSE ? console.error : () => {}
console.error = console.warn = quiet as typeof console.error
beforeEach(w.resetWorld)
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

const MAIL = 'buyer@gmail.com'
const buyWith = (c: object, x: object = {}) => api('create-subscription', { plan: 'monthly', tier: 'pro', email: MAIL, card: c, ...x })
const status = (id: string) => api('payme-status', { id })
const calls = (path: string) => pm.calls.filter((c) => c.path === path)
const charged = () => Math.round([...pp.subs.values()].flatMap((s) => s.charges).reduce((s, c) => s + c.amount - c.refunded, 0) * 100) / 100
const cron = () => api('payme-reconcile', {}, { authorization: 'Bearer cron-test' })
const paymeDoc = async (id: string) => (await db.doc(`paymeSubs/${id}`).get()).data()!
const daysLeft = (iso: string) => (Date.parse(iso) - Date.now()) / DAY
const change = (key: string, tier: string, c: object, x: object = {}) => api('create-subscription', { plan: 'monthly', tier, renewToken: renewToken('u1', key), card: c, ...x })

test('a card without a bank check: paid and delivered in one step', async () => {
  const r = await buyWith(card('OK'))
  assert.equal(r.json.state, 'done', r.json?.error)
  const k = await onlyKey()
  assert.equal(k.tier, 'pro')
  assert.equal(k.buyerEmail, MAIL)
  assert.equal(charged(), 49.9)
  assert.equal((await ledger()).length, 1)
  assert.ok((await ledger())[0].fee > 1)
  assert.equal(pp.live().length, 1)
  assert.equal(pp.calls.length, 0, 'PayPal was involved')
})
test('the next charge falls when the paid month ends, and access reaches it', async () => {
  const r = await buyWith(card('OK'))
  const s = pp.subs.get(r.json.subscriptionId)!
  const k = await onlyKey()
  assert.ok(Date.parse(k.expiresAt) > Date.parse(s.start_time), 'access would drop before the charge')
  assert.ok(Date.parse(k.expiresAt) - Date.parse(s.start_time) < DAY)
  assert.ok(daysLeft(s.start_time) >= 27.5, 'charged before the month is over')
})
test('the card token is not kept once the subscription exists', async () => {
  const r = await buyWith(card('OK'))
  assert.equal((await paymeDoc(r.json.subscriptionId)).buyerKey, null)
  for (const c of ['productKeys', 'pendingSubscriptions', 'casualLedger', 'paypalEvents'])
    assert.ok(!JSON.stringify((await db.collection(c).get()).docs.map((d) => d.data())).includes('BUYER-'), c)
})
test('declined: nothing charged, no key, the bank’s reason, and another card works', async () => {
  const r = await buyWith(card('DECLINE'))
  assert.equal(r.json.state, 'declined')
  assert.match(r.json.error, /נדחתה.*לא חויבתם/)
  assert.equal((await keys()).length, 0)
  assert.equal((await buyWith(card('OK'))).json.state, 'done')
  assert.equal(charged(), 49.9)
})
test('bank check: approved', async () => {
  const r = await buyWith(card('CHALLENGE'))
  assert.equal(r.json.state, 'challenge')
  assert.match(r.json.redirectUrl, /^https:/)
  assert.equal((await keys()).length, 0, 'a key before the money')
  assert.equal((await status(r.json.subscriptionId)).json.state, 'challenge')
  approve(r.json.subscriptionId)
  outbox.length = 0 // the page comes back before any notice
  assert.equal((await status(r.json.subscriptionId)).json.state, 'done')
  assert.equal((await onlyKey()).tier, 'pro')
})
test('bank check: refused', async () => {
  const r = await buyWith(card('CHALLENGE'))
  pp.subs.get(r.json.subscriptionId)!.sale!.state = 'failed'
  assert.equal((await status(r.json.subscriptionId)).json.state, 'declined')
  assert.equal((await keys()).length, 0)
  assert.equal(calls('generate-subscription').length, 0)
})
test('bank check approved, the window closed and no notice came: the daily check delivers', async () => {
  const r = await buyWith(card('CHALLENGE'))
  approve(r.json.subscriptionId)
  outbox.length = 0
  assert.equal((await cron()).json.failed, 0)
  assert.equal((await keys()).length, 1)
})
test('an abandoned bank check is not a fault, and is dropped after a few days', async () => {
  const r = await buyWith(card('CHALLENGE'))
  assert.equal((await cron()).json.failed, 0)
  await db.doc(`paymeSubs/${r.json.subscriptionId}`).update({ createdAt: new Date(Date.now() - 4 * DAY).toISOString() })
  await cron()
  const d = await paymeDoc(r.json.subscriptionId)
  assert.equal(d.ended, true)
  assert.equal(d.buyerKey, null)
  assert.equal(telegrams.length, 0)
})
test('pressed twice: one charge', async () => {
  const c = card('OK')
  const rs = await Promise.all([buyWith(c), buyWith(c), buyWith(c)])
  assert.equal(charged(), 49.9)
  assert.equal(pp.subs.size, 1)
  assert.ok(rs.some((r) => r.json.state === 'done'))
  assert.equal((await buyWith(c)).json.state, 'done')
  assert.equal(charged(), 49.9)
})
test('two windows at the same moment, two forms: one charge', async () => {
  await Promise.all([buyWith(card('OK')), buyWith(card('OK'))])
  await buyWith(card('OK'))
  assert.equal(charged(), 49.9)
  assert.equal((await keys()).length, 1)
})
test('the same upgrade in two windows: one charge', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  const before = charged()
  const a = await change(k.id, 'pro', card('OK'))
  assert.equal(a.json.state, 'done', a.json.error)
  const once = charged()
  assert.ok(once > before)
  await change(k.id, 'pro', card('OK'), {})
  assert.equal(pp.live().length, 1)
})
test('the answer to the charge is lost: found out, not charged again', async () => {
  pm.loseAnswer.push(/^pay-sale$/)
  const r = await buyWith(card('OK'))
  assert.equal(r.json.state, 'done')
  assert.equal(charged(), 49.9)
  assert.equal((await keys()).length, 1)
})
test('the answer to the charge is lost and PayMe stays silent: a second try does not charge again', async () => {
  pm.loseAnswer.push(/^pay-sale$/)
  pp.fail(/GET/, 1)
  const r = await buyWith(card('OK'))
  assert.notEqual(r.json.state, 'done')
  const again = await buyWith(card('OK'))
  assert.equal(again.json.state, 'done')
  assert.equal(charged(), 49.9)
  assert.equal((await keys()).length, 1)
})
test('the sale could not even be opened: nothing charged, may try again', async () => {
  pm.loseAnswer.push(/^generate-sale$/)
  const r = await buyWith(card('OK'))
  assert.equal(r.json.state, 'declined')
  assert.match(r.json.error, /לא חויבתם/)
  assert.equal(charged(), 0)
  assert.equal((await buyWith(card('OK'))).json.state, 'done')
})
test('the answer to opening the subscription is lost: one subscription', async () => {
  pm.loseAnswer.push(/^generate-subscription$/)
  const r = await buyWith(card('OK'))
  assert.equal(r.json.state, 'done')
  await cron()
  assert.equal(pp.live().length, 1)
  assert.ok((await paymeDoc(r.json.subscriptionId)).paymeSubId)
})
test('paid but the renewal cannot be set up: the customer gets the key, the owner is told once', async () => {
  const r = await buyWith(card('NOSUB'))
  assert.equal(r.json.state, 'done')
  assert.equal((await keys()).length, 1)
  await cron()
  await cron()
  assert.equal(telegrams.filter((t) => t.includes('החידוש האוטומטי לא נפתח')).length, 1)
})
test('a renewal whose notices never came: the daily check adds the month', async () => {
  const s = await buy({ uid: 'u1' })
  await daysPass((await onlyKey()).id, 31)
  renew(s)
  outbox.length = 0
  await cron()
  await cron()
  assert.ok(daysLeft((await onlyKey()).expiresAt) > 27)
  assert.ok(daysLeft((await onlyKey()).expiresAt) < 35, 'two months for one charge')
  assert.equal((await ledger()).length, 2)
})
test('a week of failed attempts: the customer is not cut twice, then paid by another card', async () => {
  const s = await buy({ uid: 'u1' })
  const id = (await onlyKey()).id
  await daysPass(id, 32)
  pp.subs.get(s)!.payme!.failed = true
  await cron()
  assert.equal((await onlyKey()).paymentFailureCount, 1)
  await cron()
  assert.equal((await onlyKey()).paymentFailureCount, 1, 'one attempt counted twice')
  pp.subs.get(s)!.status = 'CANCELLED'
  await cron()
  assert.equal((await onlyKey()).subscriptionStatus, 'past_due')
  const r = await change(id, 'pro', card('OK'))
  assert.equal(r.json.state, 'done', r.json.error)
  assert.equal((await onlyKey()).subscriptionStatus, 'active')
  assert.equal(pp.live().length, 1)
})
test('cancelling during the attempts stops them', async () => {
  const s = await buy({ uid: 'u1' })
  await daysPass((await onlyKey()).id, 31)
  pp.subs.get(s)!.payme!.failed = true
  await cron()
  const r = await api('cancel', { token: session('u1', MAIL, [s]), subscriptionId: s })
  assert.equal(r.status, 200, r.json?.error)
  assert.equal(pp.live().length, 0)
})
test('a refund whose answer is lost is not sent twice', async () => {
  const s = await buy({ uid: 'u1' })
  pm.loseAnswer.push(/^refund-sale$/)
  await api('cancel', { token: session('u1', MAIL, [s]), subscriptionId: s })
  await api('cancel', { token: session('u1', MAIL, [s]), subscriptionId: s })
  await flush()
  await cron()
  const back = 49.9 - charged()
  assert.ok(Math.abs(back - 49.9 * 0.95) < 0.02, `gave back ${back}`)
})
test('a chargeback: recorded and the owner is told', async () => {
  const s = await buy({ uid: 'u1' })
  const c = pp.subs.get(s)!.charges[0]
  c.status = 'REFUNDED'
  c.refunded = c.amount
  w.pmRefundRow(c.id, c.amount, 'Chargeback')
  telegrams.length = 0
  await cron()
  await cron()
  assert.equal(telegrams.length, 1)
  assert.equal((await ledger())[0].refundedAmount, 49.9)
})
test('the page showed a lower price: nobody is charged more than they saw', async () => {
  const r = await buyWith(card('OK', { charge: 29.9, recurring: 29.9 }))
  assert.equal(r.status, 409)
  assert.equal(r.json.firstCharge, 49.9)
  assert.equal(charged(), 0)
})
test('a few shekels of an upgrade are waived, not refused', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  await daysPass(k.id, 28)
  const before = charged()
  const r = await change(k.id, 'pro', card('OK'))
  assert.equal(r.json.state, 'done', r.json.error)
  assert.equal(charged(), before)
  assert.equal((await onlyKey()).tier, 'pro')
  assert.equal((await onlyKey()).subscriptionPrice, 49.9)
  assert.equal(pp.live().length, 1)
})
test('a coupon that brings the price under PayMe’s minimum is refused politely', async () => {
  await db.doc('coupons/TINY').set({ random: true, active: true, pct: 95, duration: 'forever', plans: 'both', usedCount: 0 })
  const r = await buyWith(card('OK'), { coupon: 'TINY' })
  assert.equal(r.status, 400)
  assert.equal(pp.subs.size, 0)
})
test('a planned change needs no charge now, and a refused card changes nothing', async () => {
  await buy({ uid: 'u1', tier: 'ultra' })
  const k = await onlyKey()
  assert.equal((await change(k.id, 'basic', card('NOSUB'))).json.state, 'declined')
  assert.ok(!(await onlyKey()).scheduledChange)
  assert.equal((await change(k.id, 'basic', card('OK'))).json.state, 'done')
  assert.ok((await onlyKey()).scheduledChange)
  assert.equal(charged(), 89.9)
  assert.equal(pp.live().length, 1)
})
test('periods ending on the 29th–31st, over a year of purchase days: never charged early, never a gap', async () => {
  const { readFileSync } = await import('node:fs')
  const { stripTypeScriptTypes } = await import('node:module')
  const src = readFileSync(new URL('../../api/paypal.ts', import.meta.url), 'utf8')
  const cut = (a: string, b: string) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)))
  const code = 'const DAY_MS = 86400000\n' + cut('const IL_CLOCK', 'function paymeTime') + cut('function paymeSchedule', "/** PayMe's own cost")
  const schedule = new Function(`${stripTypeScriptTypes(code)}; return paymeSchedule`)()
  for (let i = 0; i < 800; i++) {
    const from = new Date(Date.UTC(2026, 11, 1, 20) + i * DAY * 0.93)
    const r = schedule(from, from.getTime() - 5 * DAY)
    const il = (iso: string) => new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Jerusalem' })
    const [d, m, y] = r.date.split('/')
    assert.ok(+d >= 1 && +d <= 28, r.date)
    assert.equal(il(r.chargeAt), `${y}-${m}-${d} 08:00:00`)
    assert.equal(il(r.paidUntil), `${y}-${m}-${d} 23:59:59`)
    assert.ok(Date.parse(r.paidUntil) >= from.getTime(), 'the paid period was cut')
    assert.ok(Date.parse(r.chargeAt) - from.getTime() < 4 * DAY)
    assert.ok(`${y}-${m}-${d}` >= il(from.toISOString()).slice(0, 10), 'charged a day early')
  }
})

/* ── Moving between the two companies ── */
test('a PayPal customer upgrades after the switch: PayPal stops, PayMe goes on', async () => {
  await db.doc('appConfig/tiers').update({ paymentProvider: 'paypal' })
  const r = await api('create-subscription', { plan: 'monthly', tier: 'basic', email: MAIL, sessionToken: session('u1', MAIL), card: undefined })
  const old = pp.subs.get(r.json.subscriptionId)!
  assert.ok(old.id.startsWith('I-'))
  await paypalApproves(old.id)
  await db.doc('appConfig/tiers').update({ paymentProvider: 'payme' })
  const k = await onlyKey()
  const up = await change(k.id, 'pro', card('OK'))
  assert.equal(up.json.state, 'done', up.json.error)
  assert.equal(old.status, 'CANCELLED', 'billed by both companies')
  assert.equal((await onlyKey()).tier, 'pro')
  assert.equal(pp.live().length, 1)
})
async function paypalApproves(id: string) {
  const s = pp.subs.get(id)!
  s.status = 'ACTIVE'
  s.charges.push({ id: 'SALE-PP1', amount: 29.9, time: new Date().toISOString(), refunded: 0, status: 'COMPLETED' })
  const hook = (event_type: string, resource: object) =>
    api('webhook', { id: `WH-${event_type}`, event_type, resource }, { 'paypal-transmission-id': 'x', 'paypal-transmission-time': 'x', 'paypal-cert-url': 'https://api.sandbox.paypal.com/c', 'paypal-auth-algo': 'x', 'paypal-transmission-sig': 'good' })
  await hook('BILLING.SUBSCRIPTION.ACTIVATED', { id })
  await hook('PAYMENT.SALE.COMPLETED', { id: 'SALE-PP1', amount: { total: '29.90', currency: 'ILS' }, billing_agreement_id: id })
}
test('while PayPal is chosen, a card is refused', async () => {
  await db.doc('appConfig/tiers').update({ paymentProvider: 'paypal' })
  assert.equal((await buyWith(card('OK'))).status, 409)
  assert.equal(pm.calls.length, 0)
})
test('the page is told which company to use, and never the secret key', async () => {
  const on = (await api('get-tiers')).json
  assert.deepEqual(on.payment, { provider: 'payme', publicKey: 'pk-test', test: true })
  assert.ok(!JSON.stringify(on).includes('MPL-TEST'))
  await db.doc('appConfig/tiers').update({ paymentProvider: 'paypal' })
  assert.deepEqual((await api('get-tiers')).json.payment, { provider: 'paypal' })
})

/* ── Attempts to cheat ── */
test('test keys on the real site: PayMe is off', async () => {
  const emu = process.env.FIRESTORE_EMULATOR_HOST
  delete process.env.FIRESTORE_EMULATOR_HOST
  try {
    assert.equal((await api('get-tiers')).json.payment.provider, 'paypal')
    assert.equal((await buyWith(card('OK'))).status, 409)
  } finally {
    process.env.FIRESTORE_EMULATOR_HOST = emu
  }
  assert.equal(pm.calls.length, 0)
})
test('a forged notice does nothing, a true one only makes us look', async () => {
  const r = await buyWith(card('CHALLENGE'))
  const id = r.json.subscriptionId
  const claim = { sale_status: 'completed', payme_status: 'success', notify_type: 'sale-complete' }
  for (const k of ['', 'x'.repeat(40), callbackKey('PM-' + '0'.repeat(32))])
    assert.equal((await api('payme-callback', claim, {}, { id, k })).status, 401)
  await api('payme-callback', claim, {}, { id, k: callbackKey(id) })
  assert.equal((await keys()).length, 0)
})
test('a sale of another amount never becomes a key', async () => {
  const r = await buyWith(card('CHALLENGE'))
  pp.subs.get(r.json.subscriptionId)!.sale!.amount = 5
  approve(r.json.subscriptionId)
  await flush()
  await cron()
  assert.equal((await keys()).length, 0)
})
test('the daily check and the switch are closed to strangers', async () => {
  assert.equal((await api('payme-reconcile')).status, 403)
  assert.equal((await api('payme-reconcile', {}, { authorization: 'Bearer ' })).status, 403)
  assert.equal((await api('admin-set-payment-provider', { provider: 'paypal' })).status, 403)
  const { stepUpToken: _, ...noStepUp } = await w.adminBody({ provider: 'paypal' }) as Record<string, unknown>
  assert.equal((await api('admin-set-payment-provider', noStepUp)).status, 403)
  assert.equal((await db.doc('appConfig/tiers').get()).data()!.paymentProvider, 'payme')
})
test('the owner switches: back and forth, prices untouched; not when PayMe refuses the keys', async () => {
  const set = async (provider: string) => api('admin-set-payment-provider', await w.adminBody({ provider }))
  const tiers = (await db.doc('appConfig/tiers').get()).data()!.tiers
  assert.equal((await set('paypal')).json.payment.provider, 'paypal')
  assert.equal((await set('payme')).json.payment.provider, 'payme')
  await set('paypal')
  pp.fail(/GET/, 1)
  assert.equal((await set('payme')).status, 502)
  const now = (await db.doc('appConfig/tiers').get()).data()!
  assert.equal(now.paymentProvider, 'paypal')
  assert.deepEqual(now.tiers, tiers)
  await api('admin-set-tiers', await w.adminBody({ tiers }))
  assert.equal((await db.doc('appConfig/tiers').get()).data()!.paymentProvider, 'paypal', 'saving prices changed the company')
})
test('a refused switch says why: another account’s key, no answer, any other code', async () => {
  const set = async (provider: string) => api('admin-set-payment-provider', await w.adminBody({ provider }))
  await set('paypal')
  const key = process.env.PAYME_SELLER_ID
  process.env.PAYME_SELLER_ID = 'MPL-OF-THE-TEST-ACCOUNT'
  const wrong = await set('payme').finally(() => (process.env.PAYME_SELLER_ID = key))
  assert.equal(wrong.status, 502)
  assert.match(wrong.json.error, /לא מכירה את מפתח המוכר/)
  assert.doesNotMatch(JSON.stringify(wrong.json), /MPL/, 'the key itself was shown')
  pm.loseAnswer.push(/get-sales/)
  assert.match((await set('payme')).json.error, /לא ענתה/)
  pp.fail(/GET/, 1)
  assert.match((await set('payme')).json.error, /20000/)
  assert.equal((await db.doc('appConfig/tiers').get()).data()!.paymentProvider, 'paypal')
  assert.equal((await set('payme')).status, 200)
})
test('PayMe refuses the shop: the card isn’t blamed, the owner is told once', async () => {
  for (let i = 0; i < 3; i++) {
    const r = await buyWith(card('SHOP'))
    assert.equal(r.json.state, 'declined')
    assert.match(r.json.error, /זו לא טעות בפרטים/)
  }
  assert.equal(telegrams.filter((t) => t.includes('434')).length, 1)
  assert.equal((await keys()).length, 0)
  assert.ok(!(await db.doc('rateLimits/payme-declines').get()).exists, 'counted as a refused card')
  await buyWith(card('DECLINE'))
  assert.equal((await db.doc('rateLimits/payme-declines').get()).data()!.count, 1)
})
test('the page reports the same refusal from PayMe’s form; nothing else gets through', async () => {
  for (const code of [355, 21006, 'x', null, { a: 1 }, '<b>', 1e9]) await api('payme-trouble', { code })
  assert.equal(telegrams.length, 0)
  for (let i = 0; i < 5; i++) assert.equal((await api('payme-trouble', { code: 434 })).status, 200)
  assert.equal(telegrams.length, 1)
})
test('trying many cards is stopped', async () => {
  let last = 200
  for (let i = 0; i < 12; i++) last = (await buyWith(card('DECLINE'))).status
  assert.equal(last, 429)
  assert.ok(calls('pay-sale').length <= 10)
})
test('someone else’s purchase number tells them nothing', async () => {
  const c = card('OK')
  await buyWith(c)
  const r = await buyWith(c, { email: 'other@gmail.com' })
  assert.deepEqual(Object.keys(r.json).sort(), ['ok', 'state', 'subscriptionId'])
  assert.equal((await keys()).length, 1)
  const s = (await status(`PM-${c.id.replace(/-/g, '').toUpperCase()}`)).json
  assert.deepEqual(Object.keys(s).sort(), ['ok', 'state', 'subscriptionId'])
})

/* ── More attempts to cheat ── */
test('one purchase number, two different orders at once: what was paid for is what is given', async () => {
  for (let i = 0; i < 8; i++) {
    await w.resetWorld()
    const c = card('OK')
    await Promise.all([
      buyWith(c, { tier: 'basic', email: 'a@gmail.com' }),
      ...[1, 2, 3].map((n) => buyWith(c, { tier: 'ultra', plan: 'yearly', email: `b${n}@gmail.com` })),
    ])
    await flush()
    const k = await onlyKey()
    const price = { basic: 29.9, ultra: 899 }[k.tier as 'basic' | 'ultra']
    assert.equal(charged(), price, `paid ${charged()} for ${k.tier}`)
    assert.equal(k.planDays, k.tier === 'ultra' ? 365 : 30)
  }
})
test('changing the plan again every day does not add free days', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  await daysPass(k.id, daysLeft(k.expiresAt) - 0.6)
  const paid = charged()
  let free = 0
  for (let day = 0; day < 12 && charged() === paid; day++) {
    const now = await onlyKey()
    if (Date.parse(now.expiresAt) < Date.now()) break
    await change(k.id, day % 2 ? 'basic' : now.tier === 'ultra' ? 'pro' : 'ultra', card('OK'), { plan: day % 2 ? 'yearly' : 'monthly' })
    await flush()
    await daysPass(k.id, 1)
    free++
  }
  assert.ok(free <= 5, `${free} days without paying`)
})
test('an upgrade priced for a few days, approved after a year was added: not a year of the higher plan', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  await daysPass(k.id, 24)
  const up = await change(k.id, 'ultra', card('CHALLENGE'))
  assert.equal(up.json.state, 'challenge', up.json.error)
  const year = await change(k.id, 'basic', card('OK'), { plan: 'yearly' })
  assert.equal(year.json.state, 'done', year.json.error)
  await flush()
  assert.ok(daysLeft((await onlyKey()).expiresAt) > 360)
  approve(up.json.subscriptionId)
  await flush()
  const now = await onlyKey()
  assert.equal(now.tier, 'ultra')
  // 299 for a year of Basic is worth about 100 days of Ultra.
  const left = daysLeft(now.expiresAt)
  assert.ok(left > 90 && left < 125, `${left} days of Ultra`)
})
test('one key, two e-mail addresses at the same moment: one charge', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  const before = charged()
  await Promise.all(['x@gmail.com', 'y@gmail.com', MAIL].map((email) => change(k.id, 'ultra', card('OK'), { email })))
  await flush()
  assert.ok(charged() - before <= 60.01, `charged ${charged() - before}`)
  assert.equal(pp.live().length, 1)
})
test('made-up fields in the request change nothing', async () => {
  for (const x of [{ tier: 'free' }, { plan: 'lifetime' }, { plan: 'daily' }, { renewToken: 'x.y.z' }, { email: '' }]) {
    const r = await buyWith(card('OK'), x)
    assert.ok(r.status >= 400, JSON.stringify(x))
  }
  for (const c of [{ charge: 0 }, { charge: -1 }, { charge: 'NaN' }, { recurring: 1 }, { charge: null }]) {
    assert.equal((await buyWith(card('OK', c))).status, 409, JSON.stringify(c))
  }
  for (const c of [{ id: '../x' }, { id: 5 }, { token: '' }, { token: { a: 1 } }, { client: '' }, { name: ' ' }]) {
    assert.equal((await buyWith(card('OK', c))).status, 400, JSON.stringify(c))
  }
  assert.equal(charged(), 0)
  assert.equal((await keys()).length, 0)
  const r = await buyWith(card('OK', { firstCharge: 1, price: 1, paidAt: 'x' }), { price: 1, lockedPrice: 1, firstCharge: 0, scheduled: true })
  assert.equal(r.json.state, 'done')
  assert.equal(charged(), 49.9)
})
test('a plan cannot be bought on someone else’s key', async () => {
  await buy({ uid: 'u1', tier: 'basic' })
  const k = await onlyKey()
  const forged = renewToken('u2', k.id).split('.')
  forged[1] = renewToken('u1', k.id).split('.')[1]
  const r = await api('create-subscription', { plan: 'monthly', tier: 'ultra', renewToken: forged.join('.'), card: card('OK') })
  assert.ok(r.status >= 400)
  assert.equal((await onlyKey()).tier, 'basic')
})
test('many stolen cards from many addresses: stopped, and the owner is told', async () => {
  telegrams.length = 0
  let stopped = 0
  for (let i = 0; i < 70; i++) {
    const r = await api('create-subscription', { plan: 'monthly', tier: 'pro', email: `t${i}@gmail.com`, card: card('DECLINE') }, { 'x-forwarded-for': `10.1.${i}.1` })
    if (r.status === 429) stopped++
  }
  assert.ok(calls('pay-sale').length <= 60, `${calls('pay-sale').length} cards were tried`)
  assert.ok(stopped >= 10)
  assert.ok(telegrams.length >= 1 && telegrams.length <= 2, `${telegrams.length} notices`)
})
