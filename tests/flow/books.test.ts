// The money screens: income, partners, the partner's own page and the exports.
// Each charge shows the company it went through, that company's own fee, and
// what was given back — and every screen gives the same numbers.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
const w = await import('./world.ts')
const { PAYME, api, buy, daysPass, db, flush, ledger, onlyKey, pp, renew } = w

console.error = console.warn = () => {}
beforeEach(w.resetWorld)
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

const ME = PAYME ? 'payme' : 'paypal'
const OTHER = PAYME ? 'paypal' : 'payme'
const r2 = (n: number) => Math.round(n * 100) / 100
/** What the pretend company reports as its fee for a charge. */
const feeOf = (a: number) => (PAYME ? r2((Math.round(a * 1.2) / 100 + 1) * 1.18) : r2(a * 0.034 + 1.2))
const REFUND_FEE = PAYME ? 4.6 : 0 // 3.90 + VAT; PayPal takes nothing more
const DISPUTE_FEE = PAYME ? 41.3 : 35.4 // 35 / 30 + VAT
const admin = async (action: string, extra: object = {}) => {
  const r = await api(action, await w.adminBody(extra))
  assert.equal(r.status, 200, `${action}: ${r.json?.error}`)
  return r.json
}
const close = (a: number | undefined, b: number, what: string) => assert.ok(Math.abs((a || 0) - b) < 0.011, `${what}: ${a}, expected ${b}`)

/** A partner whose customer u1 is; returns their sign-in. */
async function partner(terms: object = { commissionType: 'percent', commissionValue: 20 }, visibility = { revenue: true, earnings: true, counts: true }) {
  const r = await admin('admin-create-referral', { name: 'Partner', code: 'yossi', loginEmail: 'partner@gmail.com', ...terms })
  await db.doc('referralPartners/yossi').update({ visibility })
  await w.makeUser('u1', 'buyer@gmail.com')
  await db.doc('users/u1').update({ referredBy: 'yossi' })
  const l = await api('partner-login', { email: 'partner@gmail.com', password: r.tempPassword })
  assert.equal(l.status, 200, l.json?.error)
  return async () => (await api('partner-stats', { token: l.json.token })).json.partner
}
/** All the screens at once, after checking that they agree with each other. */
async function screens(stats: () => Promise<any>) {
  const [income, partners, detail, sheet, page] = [
    await admin('admin-revenue-report'),
    await admin('admin-referral-report'),
    await admin('admin-referral-detail', { code: 'yossi' }),
    await admin('admin-referral-export', { code: 'yossi' }),
    await stats(),
  ]
  const p = partners.partners.find((x: any) => x.code === 'yossi')
  const earned = p.earningsByCurrency.ILS || 0
  const sum = (l: any[], f: (x: any) => number) => l.reduce((s, x) => s + (f(x) || 0), 0)
  close(sum(income.totals.partners, (x) => x.amount.ILS), earned, 'income tab, for partners')
  close(sum(detail.charges, (x) => x.payout.ILS), earned, "partner's charges in the panel")
  close(sum(sheet.payments, (x) => x.earning.ILS), earned, 'export')
  if (page.earningsByCurrency) {
    close(page.earningsByCurrency.ILS, earned, "the partner's page")
    close(sum(Object.values(page.earningsByMonth), (x: any) => x.ILS), earned, "the partner's months")
    if (page.sales && page.visibility.counts) close(sum(page.sales, (x) => x.earning.ILS), earned, "the partner's list")
    const before = page.earningsGrossByCurrency.ILS || 0
    const taken = sum(Object.values(page.earningsFeeByProvider), (x: any) => x.ILS) + (page.earningsVatByCurrency.ILS || 0)
    close(before - taken, earned, "the partner's explanation adds up")
  }
  const T = income.totals
  close((T.gross.ILS || 0) - (T.fee.ILS || 0) - (T.vat.ILS || 0) - earned, T.ownerFinal.ILS || 0, 'what is left to the owner')
  const month = income.months[0]
  close(sum(Object.values(month.providers), (x: any) => x.fee.ILS), month.fee.ILS || 0, 'fees by company')
  close(sum(month.charges, (x) => x.net), month.net.ILS || 0, 'charges of the month')
  return { income, partners: p, detail, sheet, page, month, earned }
}
const keep = (gross: number, fee: number) => gross / 1.18 - fee

test('a purchase: the company, its real fee, and the same earning everywhere', async () => {
  const stats = await partner()
  await buy({ uid: 'u1' })
  const s = await screens(stats)
  const c = s.month.charges[0]
  assert.equal(c.provider, ME)
  assert.equal(c.fee, feeOf(49.9))
  assert.equal(c.partner, 'Partner')
  assert.equal(s.month.providers[ME].count, 1)
  assert.equal(s.month.providers[OTHER].count, 0)
  close(s.earned, keep(49.9, feeOf(49.9)) * 0.2, 'earning')
  assert.equal(s.page.sales[0].provider, ME)
  assert.equal(s.partners.paidAccounts, 1)
  assert.equal(s.income.rates.payme.percent, 1.2)
  assert.equal(s.income.rates.paypal.percent, 3.4)
  assert.equal(s.income.provider, ME)
})
test('all the money back: no earning, both sides see it, the fee stays as a loss', async () => {
  const stats = await partner()
  const sub = await buy({ uid: 'u1' })
  await admin('admin-refund-subscription', { subscriptionId: sub })
  await flush()
  const s = await screens(stats)
  assert.equal(s.earned, 0)
  assert.equal(s.month.charges.length, 1, 'the sale is still listed')
  const c = s.month.charges[0]
  assert.equal(c.refunded, 49.9)
  assert.ok(c.refundedAt)
  assert.equal(c.disputed, false)
  close(s.month.gross.ILS, 0, 'income')
  close(s.month.refunded.ILS, 49.9, 'given back')
  close(s.month.ownerFinal.ILS, -(feeOf(49.9) + REFUND_FEE), 'the loss')
  assert.equal(s.partners.paidAccounts, 0)
  assert.equal(s.page.paidAccounts, 0)
  assert.equal(s.detail.accounts[0].status, 'refunded')
  const sale = s.page.sales[0]
  assert.equal(sale.returned, true)
  assert.equal(sale.refunded, 49.9)
  assert.ok(sale.refundedAt)
  close(s.page.refundedByCurrency.ILS, 49.9, 'refunds on the partner page')
})
test('part of the money back: everything follows what is left', async () => {
  const stats = await partner()
  const sub = await buy({ uid: 'u1' })
  await admin('admin-refund-subscription', { subscriptionId: sub, amount: 10 })
  await flush()
  const s = await screens(stats)
  close(s.earned, keep(39.9, feeOf(49.9) + REFUND_FEE) * 0.2, 'earning')
  assert.equal(s.page.sales[0].partly, true)
  assert.equal(s.page.sales[0].returned, false)
  assert.equal(s.partners.paidAccounts, 1)
})
test('a refund made in the company site reaches every screen', async () => {
  const stats = await partner()
  w.refundInDashboard(await buy({ uid: 'u1' }))
  await flush()
  const s = await screens(stats)
  assert.equal(s.earned, 0)
  assert.equal(s.page.sales[0].returned, true)
})
test('the bank takes the money back: marked as such, with the dispute fee', async () => {
  const stats = await partner()
  const sub = await buy({ uid: 'u1' })
  const c = pp.subs.get(sub)!.charges[0]
  c.refunded = c.amount
  c.status = 'REFUNDED'
  if (PAYME) {
    w.pmRefundRow(c.id, c.amount, 'Chargeback')
    await api('payme-reconcile', {}, { authorization: 'Bearer cron-test' })
  } else {
    w.outbox.push({ event_type: 'PAYMENT.SALE.REVERSED', resource: { id: 'REV-1', sale_id: c.id, amount: { total: '-49.90', currency: 'ILS' }, billing_agreement_id: sub } })
    assert.equal((await flush()).length, 0)
  }
  const s = await screens(stats)
  assert.equal(s.month.charges[0].disputed, true)
  close(s.month.charges[0].fee, feeOf(49.9) + DISPUTE_FEE, 'fees')
  assert.equal(s.earned, 0)
})
test('first purchase only: renewals earn nothing, on every screen', async () => {
  const stats = await partner({ commissionType: 'percent', commissionValue: 20, commissionFirstOnly: true })
  const sub = await buy({ uid: 'u1' })
  await daysPass((await onlyKey()).id, 30)
  renew(sub)
  await flush()
  const s = await screens(stats)
  assert.equal(s.page.sales.length, 2)
  close(s.earned, keep(49.9, feeOf(49.9)) * 0.2, 'earning')
  assert.deepEqual(s.page.sales.find((x: any) => x.kind === 'renewal').earning, {})
})
test('a fixed amount: kept on a sale, gone when all of it is returned', async () => {
  const stats = await partner({ commissionType: 'fixed', commissionValue: 10 })
  const sub = await buy({ uid: 'u1' })
  assert.equal((await screens(stats)).earned, 10)
  await admin('admin-refund-subscription', { subscriptionId: sub })
  await flush()
  assert.equal((await screens(stats)).earned, 0)
})
test('the partner never sees who the customer is', async () => {
  const stats = await partner()
  const sub = await buy({ uid: 'u1' })
  await admin('admin-refund-subscription', { subscriptionId: sub })
  await flush()
  const text = JSON.stringify(await stats())
  for (const secret of ['buyer@gmail.com', 'Test Buyer', sub, pp.subs.get(sub)!.charges[0].id, (await onlyKey()).id]) assert.ok(!text.includes(secret), secret)
})
test('the partner sees only what they were allowed to', async () => {
  const stats = await partner(undefined, { revenue: false, earnings: true, counts: false })
  const sub = await buy({ uid: 'u1' })
  let p = await stats()
  assert.deepEqual(p.sales, [], 'a list would tell how many sales there were')
  assert.equal(p.refundedByCurrency, null)
  await admin('admin-refund-subscription', { subscriptionId: sub })
  await flush()
  p = await stats()
  assert.equal(p.sales.length, 1, 'a refund is always shown')
  assert.equal('refunded' in p.sales[0] || 'charged' in p.sales[0], false, 'amounts the customer paid are hidden')
  await db.doc('referralPartners/yossi').update({ visibility: { revenue: false, earnings: false, counts: true } })
  assert.equal((await stats()).sales, null)
})
test('a month with both companies: each charge under its own', async () => {
  const stats = await partner()
  await buy({ uid: 'u1' })
  const at = new Date().toISOString()
  const base = { at, email: 'other@gmail.com', name: '', currency: 'ILS', amount: 100, referredBy: 'yossi', kind: 'initial' }
  await db.doc('casualLedger/a').set(PAYME ? { ...base, eventId: 'WH-1', fee: 4.6, saleId: '4AB', subscriptionId: 'I-1' } : { ...base, eventId: 'PM-SALE1-AAAAAAAAAAAA-BBBBBBBB', fee: 2.6, saleId: 'SALE1700000000-AAAAAAAAAAAA-BBBBBBBB', subscriptionId: `PM-${'0'.repeat(32)}` })
  const s = await screens(stats)
  assert.equal(s.month.providers[ME].count, 1)
  assert.equal(s.month.providers[OTHER].count, 1)
  close(s.month.providers[OTHER].fee.ILS, PAYME ? 4.6 : 2.6, 'its fee')
  close(s.month.providers[ME].fee.ILS, feeOf(49.9), 'our fee')
})
test('marking a partly refunded charge as reported leaves the charge as it was', async () => {
  const stats = await partner()
  const sub = await buy({ uid: 'u1' })
  await admin('admin-refund-subscription', { subscriptionId: sub, amount: 10 })
  await flush()
  const now = new Date()
  const report = () => admin('admin-casual-report', { year: now.getFullYear(), month: now.getMonth() + 1 })
  const row = (await report()).rows[0]
  assert.equal(row.gross, 39.9)
  assert.equal(row.refunded, 10)
  assert.equal(row.provider, ME)
  await admin('admin-mark-casual-reported', { eventId: row.eventId, reported: true, at: row.at, amount: row.gross, currency: row.currency, email: row.email, name: row.name })
  assert.equal((await ledger())[0].amount, 49.9)
  const again = (await report()).rows[0]
  assert.equal(again.gross, 39.9)
  assert.equal(again.reported, true)
  await screens(stats)
})
