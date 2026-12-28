// The mails: every copy in api/ is the kit's, and what people wrote never becomes part of the page.
//   node --experimental-strip-types --test tests/mails.test.ts
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import * as kit from '../mails/kit.ts'

const root = new URL('..', import.meta.url)
const bad = '<img src=x onerror=alert(1)>"\''
const key = 'FRML-AAAA-BBBB-CCCC'
const sub = { currency: 'ILS', subscriptionId: bad }
const all: Record<string, kit.Mail> = {
  signup: kit.signupCode('482913'),
  account: kit.accountCode('482913'),
  release: kit.releaseCode('482913'),
  panel: kit.panelCode('482913'),
  reset: kit.resetPassword('https://www.framelineapp.com/auth-action?mode=resetPassword&oobCode=a"b'),
  welcome: kit.welcome({ ...sub, key: bad, tier: 'pro', yearly: true, price: 499, nextCharge: '28.12.2027' }),
  coupon: kit.welcome({ ...sub, key, tier: 'basic', yearly: false, price: 29, firstPrice: 14.5, coupon: { code: bad, pct: 50, duration: 'first' }, nextCharge: '28.01.2027' }),
  activated: kit.activated({ key: bad, until: null, tier: 'ultra' }),
  switched: kit.switched({ ...sub, key: bad, oldDays: 365, newDays: 30, kept: 12, until: '09.01.2028', nextCharge: '28.12.2027', price: 499 }),
  renewed: kit.renewed({ ...sub, key: bad, days: 30, until: '28.12.2027', price: 55, tier: 'pro' }),
  cancelled: kit.cancelled({ until: '28.01.2027', from: 'paypal-direct', tier: 'pro' }),
  refunded: kit.cancelled({ until: null, from: 'account', tier: 'pro', refund: { status: 'done', amount: 312.4, currency: 'ILS' } }),
  byHand: kit.cancelled({ until: '28.01.2027', from: 'admin', tier: 'pro', refund: { status: 'manual' } }),
  failed: kit.failedCharge({ until: null, tier: 'pro', payme: false }),
  receipt: kit.receipt({ amount: 499, currency: 'ILS', description: bad, draft: true }),
  credit: kit.receipt({ amount: 9.5, currency: 'USD', description: bad, draft: false, credit: true, url: 'https://x.test/?a=1&b="2' }),
  reminder: kit.reminder({ url: 'https://www.framelineapp.com/buy?renew=a.b"c', until: '02.01.2027', days: 1, tier: null, linkDays: 14 }),
  yearly: kit.yearly({ year: 2026, charges: [{ date: '14.03.2026', amount: 55, currency: 'ILS' }], totals: [{ amount: 55, currency: 'ILS' }, { amount: 9, currency: 'USD' }] }),
  round: kit.roundReady({ project: bad, round: 2, by: bad }),
  purge: kit.purge({ trial: true, last: true, days: 1, date: '11.01.2027' }),
  reply: kit.reply({ name: bad, subject: bad, message: bad, reply: `${bad}\nשורה` }),
  partner: kit.partnerWelcome({ name: bad, email: bad, code: bad, password: bad, terms: bad }),
  terms: kit.partnerTerms({ name: bad, before: bad, after: bad }),
  news: kit.newsletter({ subject: 'x', heading: bad, body: '<p>שלום</p>', unsubscribe: 'https://www.framelineapp.com/api/paypal?action=unsubscribe&uid=1' }),
}

test('every copy in api/ is the same as the kit', () => {
  execFileSync(process.execPath, ['scripts/mails.mjs', '--check'], { cwd: root })
})

for (const [name, m] of Object.entries(all))
  test(`${name}: whole, safe, and leads somewhere`, () => {
    assert.ok(m.subject.trim() && !/undefined|null|NaN|\$\{/.test(m.subject + m.html), 'something is missing')
    assert.ok(!m.html.includes('<img src=x'), 'what a person wrote became a part of the page')
    // Every opened tag is closed, so that no mail program has to guess.
    for (const tag of ['table', 'tr', 'td', 'div', 'p', 'a', 'span', 'h1', 'h2', 'b'])
      assert.equal((m.html.match(new RegExp(`<${tag}[ >]`, 'g')) ?? []).length, (m.html.match(new RegExp(`</${tag}>`, 'g')) ?? []).length, tag)
    // Questions go to the contact page and not to the mailbox. (The newsletter and the owner's own code have another foot.)
    if (!['news', 'panel'].includes(name)) assert.match(m.html, /https:\/\/www\.framelineapp\.com\/contact/)
    assert.doesNotMatch(m.html, /להשיב|השיבו/)
    for (const [, file] of m.html.matchAll(/framelineapp\.com(\/(?:mail|fonts)\/[\w.-]+)/g)) assert.ok(existsSync(new URL(`public${file}`, root)), file)
    assert.ok(m.html.length < 100_000, 'Gmail cuts a mail that is longer')
  })

test('a code is said in the subject and in the plain text too', () => {
  for (const m of [all.signup, all.account, all.release, all.panel]) assert.ok(m.subject.includes('482913') && m.text?.includes('482913'))
})
test('what was paid is the lower first price of a coupon, and the full price is said', () => {
  assert.match(all.coupon.html, /₪14\.5/)
  assert.match(all.coupon.html, /₪29/)
})
test('the newsletter carries the way out of the list', () => assert.match(all.news.html, /action=unsubscribe&amp;uid=1/))
