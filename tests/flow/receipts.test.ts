// Receipts through SUMIT, for both payment companies: one per charge and one
// credit document per refund, only while the owner's switch is on.
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
const w = await import('./world.ts')
const { PAYME, api, buy, daysPass, db, flush, mails, onlyKey, renew, sumit, telegrams } = w

console.error = console.warn = () => {}
beforeEach(w.resetWorld)
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

process.env.CRON_SECRET = 'cron-test'
const daily = () => api('payme-reconcile', {}, { authorization: 'Bearer cron-test' })
const admin = async (action: string, extra: object = {}) => {
  const r = await api(action, await w.adminBody(extra))
  assert.equal(r.status, 200, `${action}: ${r.json?.error}`)
  return r.json
}
const refund = async (subscriptionId: string, amount?: number) => {
  await admin('admin-refund-subscription', { subscriptionId, amount })
  assert.equal((await settle()).length, 0)
}
/** Everything the companies tell us, also what they say while we're busy
 *  with our own cancellation (a lock of two minutes). */
const settle = async () => {
  for (const d of (await db.collection('productKeys').get()).docs) await d.ref.update({ cancelLockAt: null })
  return flush()
}
const receiptMails = () => mails.filter((m) => /קבלה|זיכוי/.test(m.subject))

test('switch off: nothing is sent to SUMIT, and nothing waits for later', async () => {
  await sumit.on()
  await db.doc('appConfig/global').set({ receiptsEnabled: false })
  await refund(await buy())
  await db.doc('appConfig/global').set({ receiptsEnabled: true })
  await daily()
  assert.deepEqual(sumit.calls, [])
  assert.equal((await db.collection('receipts').get()).size, 0)
})

test('a purchase and a renewal: one receipt each, mailed, under the right company', async () => {
  await sumit.on()
  const sub = await buy()
  await flush()
  assert.equal(sumit.docs.length, 1, 'first charge')
  const d = sumit.docs[0]
  assert.deepEqual([d.Type, d.amount, d.email, d.via, d.draft], ['Receipt', 49.9, 'buyer@gmail.com', PAYME ? 'PayMe' : 'PayPal', false])
  assert.equal(receiptMails().length, 1)
  assert.equal(receiptMails()[0].to, 'buyer@gmail.com')
  assert.equal(receiptMails()[0].attachments?.length, 1)

  await daysPass((await onlyKey()).id, 30)
  const ev = renew(sub)
  w.outbox.push(ev, ev, structuredClone(ev)) // told more than once
  await flush()
  await daily()
  assert.equal(sumit.docs.length, 2, 'the renewal')
  assert.equal(receiptMails().length, 2)
  const list = (await admin('admin-list-receipts')).receipts
  assert.deepEqual(list.map((x: any) => [x.kind, x.provider, x.state]), Array(2).fill(['receipt', PAYME ? 'payme' : 'paypal', 'issued']))
})

test('an upgrade: a receipt for the difference that was charged', async () => {
  await sumit.on()
  await w.makeUser('u1', 'buyer@gmail.com')
  await buy({ uid: 'u1' })
  const key = await onlyKey()
  await buy({ uid: 'u1', tier: 'ultra', renewToken: w.renewToken('u1', key.id) })
  const paid = (await w.ledger()).map((x) => x.amount).sort()
  assert.equal(paid.length, 2)
  assert.deepEqual(sumit.docs.map((d) => d.amount).sort(), paid)
})

test('all of it refunded: the receipt is cancelled, once', async () => {
  await sumit.on()
  await refund(await buy())
  await daily()
  assert.equal(sumit.docs.length, 2)
  assert.deepEqual([sumit.docs[1].Type, sumit.docs[1].of, sumit.docs[1].amount], ['CreditReceipt', sumit.docs[0].DocumentID, 49.9])
  assert.ok(sumit.calls.includes('cancel'))
  assert.match(receiptMails()[1].subject, /זיכוי/)
})

test('part of it refunded: a credit document for that part', async () => {
  await sumit.on()
  await refund(await buy(), 10)
  assert.equal(sumit.docs.length, 2)
  assert.deepEqual([sumit.docs[1].Type, sumit.docs[1].of, sumit.docs[1].amount], ['CreditReceipt', sumit.docs[0].DocumentID, 10])
  assert.equal(sumit.calls.includes('cancel'), false)
})

test('a refund made in the company site gets its credit document too', async () => {
  await sumit.on()
  w.refundInDashboard(await buy())
  await flush()
  assert.deepEqual(sumit.docs.map((d) => d.Type), ['Receipt', 'CreditReceipt'])
})

test('SUMIT refuses: the owner hears once, the payment stands, the daily run fixes it', async () => {
  await sumit.on()
  sumit.next = Array(40).fill('refuse')
  await refund(await buy())
  assert.equal((await onlyKey()).tier, 'pro')
  assert.equal(sumit.docs.length, 0)
  assert.equal(telegrams.filter((t) => t.includes('קבלה לא הופקה')).length, 1)
  assert.equal((await admin('admin-list-receipts')).receipts.some((x: any) => x.state === 'waiting' && /פרטי העסק|המקורית/.test(x.error)), true)
  sumit.next = []
  await daily()
  assert.deepEqual(sumit.docs.map((d) => d.Type), ['Receipt', 'CreditReceipt'])
  assert.equal(receiptMails().length, 2)
})

test('SUMIT made it but the answer got lost: found again, never made twice', async () => {
  await sumit.on()
  sumit.next = ['lose']
  const sub = await buy()
  await daily()
  assert.equal(sumit.docs.length, 1)
  assert.equal(receiptMails().length, 1)
  sumit.next = ['lose']
  await refund(sub)
  await daily()
  await daily()
  assert.equal(sumit.docs.length, 2)
  assert.equal(receiptMails().length, 2)
})

test('the mailbox was down: the same receipt is mailed the next day', async () => {
  await sumit.on()
  w.mailDown.times = 50
  await buy()
  w.mailDown.times = 0
  await daily()
  assert.equal(sumit.docs.length, 1)
  assert.equal(receiptMails().length, 1)
})

test('before the real mode is on: drafts, and the test button makes only drafts', async () => {
  await sumit.on(false)
  await refund(await buy())
  assert.deepEqual(sumit.docs.map((d) => [d.Type, d.draft]), [['Receipt', true], ['CreditReceipt', true]])
  process.env.SUMIT_LIVE = 'true'
  const r = await admin('admin-test-sumit', { targetEmail: 'me@gmail.com' })
  assert.equal(r.ok && r.draft && r.credit.ok, true)
  assert.equal(sumit.docs.slice(2).every((d) => d.draft), true)
})
