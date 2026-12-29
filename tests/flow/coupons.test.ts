// Discount codes under attack: guessing, floods, many buyers at one moment,
// one person with many addresses. Runs with both companies (see package.json).
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
const w = await import('./world.ts')
const { api, approve, buy, card, db, flush, onlyKey, pp, telegrams, PAYME } = w

const quiet = process.env.VERBOSE ? console.error : () => {}
console.error = console.warn = quiet as typeof console.error
beforeEach(w.resetWorld)
after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200))

const from = (ip: string) => ({ 'x-forwarded-for': ip })
const put = (code: string, x: object = {}) => db.doc(`coupons/${code}`).set({ random: true, active: true, pct: 50, duration: 'forever', plans: 'both', usedCount: 0, ...x })
const check = (code: unknown, x: object = {}, ip = '1.1.1.1') => api('coupon-check', { code, plan: 'monthly', tier: 'pro', ...x }, from(ip))
const order = (coupon: unknown, email: string, x: object = {}, ip = '1.1.1.1') => api('create-subscription', { plan: 'monthly', tier: 'pro', email, coupon, ...x }, from(ip))
const used = async (code: string) => (await db.doc(`coupons/${code}`).get()).data()!.usedCount
const admin = async (action: string, x: object) => api(action, await w.adminBody(x))
const GOOD = 'GOOD-7KQ2XMWP'

/* ── The codes themselves ── */
test('the code is exactly what the owner typed', async () => {
  for (const code of ['75P', 'SUMMER20', 'a-b-c']) {
    const r = await admin('admin-create-coupon', { code, pct: 20 })
    assert.equal(r.json.code, code.toUpperCase(), r.json.error)
    assert.equal((await check(code)).json.valid, true)
  }
  assert.equal((await admin('admin-create-coupon', { code: '75p', pct: 50 })).status, 400, 'made twice')
  assert.equal((await db.doc('coupons/75P').get()).data()!.pct, 20)
  for (const bad of ['שלום', 'AB', 'A/../B', 'A B!', 'X'.repeat(33)]) assert.equal((await admin('admin-create-coupon', { code: bad, pct: 20 })).status, 400, bad)
  assert.equal((await admin('admin-create-coupon', { code: 'ZERO', pct: 100 })).status, 400)
  assert.equal((await api('admin-create-coupon', { code: 'MINE', pct: 20 })).status, 403)
})
test('left empty, the server draws the code', async () => {
  const made = new Set<string>()
  for (let i = 0; i < 40; i++) made.add((await admin('admin-create-coupon', { code: ' ', pct: 20 })).json.code)
  assert.equal(made.size, 40)
  for (const c of made) assert.match(c, /^[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}$/)
})
test('a code deleted and made again is new for everyone', async () => {
  await admin('admin-create-coupon', { code: '75P', pct: 50 })
  await buy({ coupon: '75P', email: 'a@gmail.com' })
  assert.equal((await order('75P', 'a@gmail.com')).status >= 400, true)
  await admin('admin-delete-coupon', { code: '75P' })
  assert.equal((await db.collection('coupons/75P/uses').get()).size, 0)
  assert.equal((await check('75P')).json.valid, false)
})
test('used before today, written under the address itself: still once', async () => {
  await put('75P', { random: false })
  await db.doc('coupons/75P/uses/old@gmail.com').set({ email: 'old@gmail.com' })
  assert.equal((await order('75P', 'old@gmail.com')).status, 400)
  assert.ok((await order('75P', 'new@gmail.com')).json.ok)
})
test('a net of addresses guessing together: sixty guesses, then typed codes wait and drawn ones go on', async () => {
  await put('75P', { random: false })
  await put(GOOD)
  for (let i = 0; i < 60; i++) await check(`WRONG-${i}00`, {}, `3.3.${i}.1`)
  const hidden = await check('75P', {}, '7.7.7.7')
  assert.equal(hidden.json.valid, false)
  assert.deepEqual(hidden.json, (await check('NOTHING', {}, '7.7.7.8')).json, 'it says that the code exists')
  assert.equal((await order('75P', 'a@gmail.com', {}, '7.7.7.9')).status, 400)
  assert.equal((await check(GOOD, {}, '7.7.7.7')).json.valid, true)
  await db.doc('rateLimits/coupon-misses').update({ windowStart: Date.now() - 3_600_001 })
  assert.equal((await check('75P', {}, '7.7.7.7')).json.valid, true, 'an hour later')
})
test('small letters, spaces and marks that come along with a copied code are fine', async () => {
  await put(GOOD)
  assert.equal((await check('  \u200fgood-7kq2xmwp \u200e')).json.valid, true)
})

/* ── Guessing ── */
test('every refusal looks the same: here and at the payment', async () => {
  await put('OFF', { active: false })
  await put('OLD', { expiresAt: Date.now() - 1000 })
  await put('FULL', { maxUses: 1, usedCount: 1 })
  await put('YEAR', { plans: 'yearly' })
  const seen = new Set<string>()
  let i = 0
  for (const c of ['OFF', 'OLD', 'FULL', 'YEAR', 'NOTHING', '', 'a', 'coupons/OFF', '../x', 'א'.repeat(9), { a: 1 }, 'X'.repeat(5000)]) {
    i++
    const a = await check(c, {}, `2.2.2.${i}`)
    seen.add(`${a.status} ${JSON.stringify(a.json)}`)
    if (c === '') continue // no code = a plain purchase
    const b = await order(c, `p${i}@gmail.com`, {}, `2.2.3.${i}`)
    assert.equal(b.json.error, a.json.error)
    assert.equal(b.status, 400)
  }
  assert.equal(seen.size, 1, [...seen].join('\n'))
  assert.equal(pp.subs.size, 0)
})
test('ten wrong codes and the address waits, even with the right one; others go on', async () => {
  await put(GOOD)
  for (let i = 0; i < 10; i++) assert.equal((await check(`WRONG-${i}00`)).status, 200)
  assert.equal((await check(GOOD)).status, 429)
  assert.equal((await order(GOOD, 'a@gmail.com')).status, 429, 'the payment page is a way around')
  assert.equal(pp.subs.size, 0)
  assert.equal((await check(GOOD, {}, '9.9.9.9')).json.valid, true)
})
test('wrong codes at the payment count too', async () => {
  await put(GOOD)
  for (let i = 0; i < 10; i++) assert.equal((await order(`WRONG-${i}00`, `x${i}@gmail.com`)).status, 400)
  assert.equal((await order('WRONG-999', 'y@gmail.com')).status, 429)
  assert.equal((await check(GOOD)).status, 429)
})
test('sixty wrong codes sent at one moment: no more than ten are looked at', async () => {
  const all = await Promise.all(Array.from({ length: 60 }, (_, i) => check(`WRONG-${i}00`)))
  const looked = all.filter((r) => r.status === 200).length
  assert.ok(looked <= 10, `${looked} were looked at`)
})
test('a home with IPv6 is one guesser, however many addresses it has', async () => {
  for (let i = 0; i < 10; i++) await check(`WRONG-${i}00`, {}, `2a00:a040:19c:1::${i}`)
  assert.equal((await check('WRONG-999', {}, '2a00:a040:19c:1:ffff:1:2:3')).status, 429)
  assert.equal((await check('WRONG-999', {}, '2a00:a040:19c:2::1')).status, 200)
})
test('the right code never uses up the tries', async () => {
  await put(GOOD)
  for (let i = 0; i < 30; i++) assert.equal((await check(GOOD)).json.valid, true)
})
test('a guessing attack from many addresses is reported once', async () => {
  for (let i = 0; i < 75; i++) await check(`WRONG-${i}00`, {}, `3.3.${i}.1`)
  assert.equal(telegrams.filter((t) => t.includes('קופון')).length, 1)
})

/* ── Using it more than allowed ── */
test('a code for one use, six buyers at one moment: one gets it', async () => {
  await put(GOOD, { maxUses: 1 })
  const all = await Promise.all(Array.from({ length: 6 }, (_, i) => order(GOOD, `b${i}@gmail.com`, {}, `4.4.4.${i}`)))
  assert.equal(all.filter((r) => r.json.ok).length, 1)
  assert.equal(pp.subs.size, 1)
  approve(all.find((r) => r.json.ok)!.json.subscriptionId)
  await flush()
  assert.equal(await used(GOOD), 1)
  assert.equal((await order(GOOD, 'late@gmail.com')).status, 400)
  assert.equal((await db.collection(`coupons/${GOOD}/holds`).get()).size, 0)
})
test('a place taken and never paid for comes back', async () => {
  await put(GOOD, { maxUses: 1 })
  assert.ok((await order(GOOD, 'slow@gmail.com')).json.ok)
  assert.equal((await order(GOOD, 'next@gmail.com')).status, 400)
  const h = (await db.collection(`coupons/${GOOD}/holds`).get()).docs[0]
  await h.ref.update({ until: Date.now() - 1 })
  assert.ok((await order(GOOD, 'next@gmail.com')).json.ok)
})
test('the same buyer may try again with the code', async () => {
  await put(GOOD, { maxUses: 1 })
  assert.ok((await order(GOOD, 'me@gmail.com', PAYME ? { card: card('DECLINE') } : {})).json.ok)
  const r = await order(GOOD, 'me@gmail.com', PAYME ? { card: card('OK') } : {})
  assert.ok(r.json.ok, r.json.error)
  if (PAYME) assert.equal(r.json.state, 'done')
})
test('one person, many spellings of one address: once', async () => {
  await put(GOOD)
  await buy({ coupon: GOOD, email: 'dan.levi@gmail.com' })
  assert.equal(await used(GOOD), 1)
  for (const again of ['danlevi@gmail.com', 'd.a.n.levi+1@gmail.com', 'DanLevi@googlemail.com', 'dan.levi@gmail.com'])
    assert.ok(!(await order(GOOD, again)).json.ok, again)
  assert.ok((await order(GOOD, 'other@gmail.com')).json.ok)
})
test('one person, two spellings at one moment: once', async () => {
  await put(GOOD)
  const r = await Promise.all(['dan@gmail.com', 'dan+1@gmail.com', 'd.an@gmail.com'].map((e) => order(GOOD, e)))
  assert.equal(r.filter((x) => x.json.ok).length, 1)
})
test('paid from an account with another address: the use is written on the buyer', async () => {
  await put(GOOD)
  const r = await order(GOOD, 'typed@gmail.com')
  pp.subs.get(r.json.subscriptionId)!.email = 'paypal-account@example.com'
  approve(r.json.subscriptionId)
  await flush()
  const uses = await db.collection(`coupons/${GOOD}/uses`).get()
  assert.deepEqual(uses.docs.map((d) => d.data().email), ['typed@gmail.com'])
})
test('a refused card gives the place back at once', { skip: !PAYME }, async () => {
  await put(GOOD, { maxUses: 1 })
  assert.equal((await order(GOOD, 'a@gmail.com', { card: card('DECLINE') })).json.state, 'declined')
  assert.equal((await order(GOOD, 'b@gmail.com', { card: card('OK') })).json.state, 'done')
  assert.equal(await used(GOOD), 1)
})

/* ── The price ── */
test('what the page shows is what is charged, for every tier, cycle and kind of code', async () => {
  for (const duration of ['forever', 'first'])
    for (const plan of ['monthly', 'yearly'] as const)
      for (const tier of ['basic', 'pro', 'ultra']) {
        await w.resetWorld()
        await put(GOOD, { duration, pct: 30 })
        const p = (await check(GOOD, { plan, tier })).json
        assert.ok(p.finalPrice > 0 && p.valid)
        const id = await buy({ coupon: GOOD, plan, tier })
        assert.equal(pp.subs.get(id)!.charges[0].amount, p.finalPrice, `${tier} ${plan} ${duration}`)
        assert.equal((await onlyKey()).subscriptionPrice, p.recurringPrice, `${tier} ${plan} ${duration}: after`)
      }
})
test('a price or a discount sent by the page changes nothing', async () => {
  await put(GOOD, { pct: 10 })
  const r = await order(GOOD, 'a@gmail.com', { pct: 99, price: 1, finalPrice: 1, amount: 1, couponPct: 99, duration: 'forever' })
  approve(r.json.subscriptionId)
  await flush()
  assert.equal((await onlyKey()).subscriptionPrice, 45)
})
test('under PayMe’s minimum the page says it before the payment', { skip: !PAYME }, async () => {
  await put(GOOD, { pct: 95 })
  const r = await check(GOOD)
  assert.equal(r.json.valid, false)
  assert.match(r.json.error, /לא מתאים/)
})
