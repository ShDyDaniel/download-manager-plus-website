/**
 * Every mail Frameline sends, in the look of the site: a dark head with the mark and the title,
 * the slanted cut with its orange line, and under it a white sheet, as the quote on the home page.
 *
 * What mail programs allow is less than what a browser does, so:
 *  - tables and inline styles; the <style> block only improves on what already works without it;
 *  - the cut is a picture that paints only what is above the line, so that the sheet under it
 *    may be turned dark by a program that does so, and still fits;
 *  - Gmail on an iPhone turns the colours of dark parts over: the head is kept dark by its picture
 *    (pictures it leaves alone) and the white title by the two blend layers (.gs .gd).
 */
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

export interface Mail {
  subject: string
  html: string
  text?: string
}
const PLAN: Record<string, string> = { free: 'חינם', basic: 'Basic', pro: 'Pro', ultra: 'Ultra' }
const plan = (tier?: string | null) => ltr(PLAN[String(tier || 'pro').toLowerCase()] ?? 'Pro')
const planPlain = (tier?: string | null) => PLAN[String(tier || 'pro').toLowerCase()] ?? 'Pro'
const cycle = (days: number) => (days >= 360 ? 'שנתי' : 'חודשי')

/* ── codes ── */
export const signupCode = (value: string): Mail => ({
  subject: `קוד אימות: ${value} · פריימליין`,
  text: `קוד האימות שלכם: ${value}\nתקף ל-15 דקות.`,
  html: frame({
    title: 'קוד האימות שלכם',
    peek: `הקוד: ${esc(value)}. תקף ל־15 דקות.`,
    body: text('הזינו את הקוד בתוכנה כדי לסיים את ההרשמה:') + code(value) + small('הקוד תקף ל־15 דקות. אל תשתפו אותו עם אף אחד.') + small('לא ביקשתם אותו? אפשר להתעלם מהמייל הזה.'),
  }),
})
export const accountCode = (value: string): Mail => ({
  subject: `קוד אימות: ${value} · פריימליין`,
  text: `קוד אימות לחשבון שלכם: ${value}\nתקף ל-15 דקות.`,
  html: frame({
    title: 'אימות כתובת המייל',
    peek: `הקוד: ${esc(value)}. תקף ל־15 דקות.`,
    body:
      text('הוספנו דרישה לאמת את כתובת המייל לכל המשתמשים. הזינו את הקוד בתוכנה כדי להמשיך:') +
      code(value) +
      small('הקוד תקף ל־15 דקות.') +
      small(`לא ביקשתם אותו? ייתכן שמישהו מנסה להיכנס לחשבון שלכם. ${link(`${SITE}/contact`, 'לחצו כאן')} כדי לספר לנו.`),
  }),
})
export const releaseCode = (value: string): Mail => ({
  subject: `קוד לשחרור מחשב: ${value} · פריימליין`,
  text: `הקוד לשחרור מחשב מהחשבון: ${value}\nתקף ל-15 דקות.`,
  html: frame({
    title: 'שחרור מחשב מהחשבון',
    peek: `הקוד: ${esc(value)}. תקף ל־15 דקות.`,
    body: text('ביקשתם לשחרר מחשב מהחשבון שלכם. זה הקוד לאישור:') + code(value) + small('הקוד תקף ל־15 דקות.') + small('לא ביקשתם? אפשר להתעלם מהמייל הזה. לא בוצע שום שינוי.'),
  }),
})
export const panelCode = (value: string): Mail => ({
  subject: `קוד כניסה לאדמין: ${value} · פריימליין`,
  text: `קוד הכניסה לפאנל הניהול: ${value}\nתקף ל-10 דקות.`,
  html: frame({
    title: 'קוד כניסה לפאנל הניהול',
    body: text('מישהו מנסה להיכנס לפאנל הניהול. הקוד לאישור הכניסה:') + code(value) + small('הקוד תקף ל־10 דקות. אם זה לא אתה, מישהו יודע את הסיסמה שלך. החלף אותה מיד.'),
    foot: 'נשלח רק למנהל המערכת.',
  }),
})
export const resetPassword = (url: string): Mail => ({
  subject: 'איפוס סיסמה · פריימליין',
  html: frame({
    title: 'איפוס סיסמה',
    peek: 'הקישור תקף לשעה אחת.',
    body:
      text('קיבלנו בקשה לאפס את הסיסמה לחשבון שלכם בפריימליין. לחצו על הכפתור כדי לקבוע סיסמה חדשה.') +
      button(esc(url), 'קביעת סיסמה חדשה') +
      small('הקישור תקף לשעה אחת בלבד.') +
      small('לא ביקשתם לאפס? אפשר להתעלם מהמייל הזה. אי אפשר להחליף לכם את הסיסמה בלי הלחיצה על הכפתור.') +
      small(`הכפתור לא עובד? העתיקו את הקישור לדפדפן:<br><span dir="ltr" style="display:block;margin-top:6px;font-size:12px;line-height:1.5;word-break:break-all;text-align:left;">${esc(url)}</span>`),
  }),
})

/* ── a subscription ── */
export const welcome = (a: {
  key: string
  tier?: string
  yearly: boolean
  price: number
  firstPrice?: number
  coupon?: { code: string; pct: number; duration: 'forever' | 'first' } | null
  currency: string
  nextCharge: string
  subscriptionId: string
}): Mail => {
  const now = typeof a.firstPrice === 'number' && a.firstPrice < a.price ? a.firstPrice : a.price
  return {
    subject: `המנוי שלכם פעיל · פריימליין ${planPlain(a.tier)}`,
    html: frame({
      title: `מנוי ${plan(a.tier)} פעיל`,
      peek: 'כאן המפתח שלכם ופרטי המנוי.',
      body:
        text(`תודה שהצטרפתם לפריימליין. זה המפתח שלכם:`) +
        key(a.key) +
        title('פרטי המנוי') +
        rows([
          ['המסלול', `${plan(a.tier)}, ${a.yearly ? 'שנתי' : 'חודשי'}`],
          a.coupon && ['קופון', `${ltr(esc(a.coupon.code))}, ${ltr(`${esc(a.coupon.pct)}%`)} הנחה`],
          a.coupon?.duration === 'first' && ['מהחיוב הבא', `${money(a.price, a.currency)} ל${a.yearly ? 'שנה' : 'חודש'}, המחיר המלא`],
          ['החיוב הבא', ltr(esc(a.nextCharge))],
          ['חידוש', 'אוטומטי, עד שמבטלים'],
        ]) +
        sum('שולם עכשיו', money(now, a.currency)) +
        button(`${SITE}/account`, 'ניהול המנוי') +
        small(`בדף החשבון רואים את החיובים ומבטלים בכל רגע.<br>מספר המנוי: ${ltr(esc(a.subscriptionId))}`),
    }),
  }
}
const OPENS: Record<string, string[]> = {
  basic: ['הצעות מחיר ומעקב זמן עבודה', 'סבבי תיקונים ומסירה ללקוח', 'כיווץ וידאו', 'חוקי מיון משלכם בהורדות'],
  pro: ['סנכרון אוטומטי של מצלמות והקלטות', 'תמלול וכתוביות', 'סבבי תיקונים ומסירה ללקוח', 'הצעות מחיר ומעקב זמן עבודה', 'כיווץ וידאו וחוקי מיון בהורדות'],
}
export const activated = (a: { key: string; until: string | null; tier?: string }): Mail => ({
  subject: `החשבון שלכם פעיל · פריימליין ${planPlain(a.tier)}`,
  html: frame({
    title: `החשבון שלכם עכשיו ${plan(a.tier)}`,
    peek: 'המפתח הופעל, ואפשר להתחיל לעבוד.',
    body:
      text('המפתח הופעל, ואפשר להתחיל לעבוד. אין צורך לעשות שום דבר נוסף.') +
      rows([
        ['המפתח', `<span dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;">…${esc(a.key.slice(-8))}</span>`],
        ['בתוקף עד', a.until ? ltr(esc(a.until)) : 'ללא תפוגה'],
      ]) +
      title('מה פתוח לכם עכשיו') +
      list(OPENS[String(a.tier || 'pro').toLowerCase()] ?? OPENS.pro) +
      button(`${SITE}/account`, 'החשבון שלי'),
  }),
})
export const switched = (a: { key: string; oldDays: number; newDays: number; kept: number; until: string; nextCharge: string; price: number; currency: string; subscriptionId: string }): Mail => ({
  subject: `עברתם למסלול ${cycle(a.newDays)} · פריימליין`,
  html: frame({
    title: `עברתם למסלול ${cycle(a.newDays)}`,
    peek: `הגישה שלכם תקפה עד ${esc(a.until)}.`,
    body:
      text(`המעבר מהמסלול ה${cycle(a.oldDays)} למסלול ה${cycle(a.newDays)} הושלם. המנוי הקודם בוטל, ולא תחויבו עליו שוב.`) +
      rows([
        ['שולם עכשיו', money(a.price, a.currency)],
        a.kept > 0 && ['ימים שנשמרו לכם', `${ltr(esc(a.kept))} ימים מהמסלול הקודם, נוספו לחדש`],
        ['החיוב הבא', `${ltr(esc(a.nextCharge))}, ${money(a.price, a.currency)}`],
      ]) +
      sum('הגישה תקפה עד', ltr(esc(a.until))) +
      key(a.key, 'המפתח שלכם נשאר אותו דבר') +
      small(`אין צורך להזין שום דבר בתוכנה. לביטול בכל רגע: ${link(`${SITE}/account`, 'החשבון שלי')}.<br>מספר המנוי החדש: ${ltr(esc(a.subscriptionId))}`),
  }),
})
export const renewed = (a: { key: string; days: number; until: string; price: number; currency: string; subscriptionId: string; tier?: string }): Mail => ({
  subject: `המנוי ה${cycle(a.days)} שלכם חודש · פריימליין`,
  html: frame({
    title: 'המנוי שלכם חודש',
    peek: `הגישה שלכם תקפה עד ${esc(a.until)}.`,
    body:
      text(`החיוב על פריימליין ${plan(a.tier)} עבר, והמנוי ה${cycle(a.days)} חודש. אין צורך לעשות שום דבר, העבודה ממשיכה כרגיל.`) +
      rows([
        ['שולם', `${money(a.price, a.currency)} ל${a.days >= 360 ? 'שנה' : 'חודש'} הקרוב${a.days >= 360 ? 'ה' : ''}`],
        ['החיוב הבא', 'אוטומטי, סמוך לסיום התוקף'],
      ]) +
      sum('הגישה תקפה עד', ltr(esc(a.until))) +
      key(a.key, 'המפתח שלכם נשאר אותו דבר') +
      small(`לניהול או לביטול בכל רגע: ${link(`${SITE}/account`, 'החשבון שלי')}.<br>מספר המנוי: ${ltr(esc(a.subscriptionId))}`),
  }),
})
export const cancelled = (a: {
  until: string | null
  from: 'account' | 'paypal-direct' | 'payme-direct' | 'admin'
  tier?: string
  refund?: { status: 'done'; amount: number; currency: string } | { status: 'manual' }
}): Mail => {
  const where = {
    account: 'הביטול נעשה בדף החשבון באתר.',
    admin: 'הביטול נעשה על ידי צוות התמיכה של פריימליין.',
    'payme-direct': 'הביטול נעשה דרך חברת הסליקה.',
    'paypal-direct': `הביטול נעשה מתוך חשבון ${ltr('PayPal')} שלכם.`,
  }[a.from]
  return {
    subject: 'אישור ביטול מנוי · פריימליין',
    html: frame({
      title: 'המנוי שלכם בוטל',
      peek: 'לא תחויבו שוב.',
      body:
        text(`קיבלנו את הבקשה לבטל את מנוי פריימליין ${plan(a.tier)}. ${where} לא תחויבו שוב.`) +
        (a.refund?.status === 'done'
          ? sum('החזר על החלק שלא נוצל', money(a.refund.amount.toFixed(2), a.refund.currency)) +
            small('ההחזר נשלח לאמצעי התשלום שבו שילמתם. בכרטיס אשראי הוא מופיע בדרך כלל תוך כמה ימי עסקים, ולפעמים רק בחיוב החודשי הבא.') +
            small(`הגישה ל־${plan(a.tier)} הסתיימה, והחשבון חזר למסלול החינמי.`)
          : sum(`הגישה ל־${plan(a.tier)} פעילה עד`, a.until ? ltr(esc(a.until)) : '—') +
            small(
              a.refund?.status === 'manual'
                ? 'את ההחזר על החלק שלא נוצל נחשב ונשלח אליכם ידנית תוך שלושה ימי עסקים.'
                : 'התקופה ששילמתם עליה נשארת שלכם עד סופה. אחריה החשבון חוזר למסלול החינמי.',
            )) +
        small(`שיניתם את דעתכם? אפשר להירשם מחדש בכל רגע ב${link(`${SITE}/buy`, 'דף המחירים')}.`),
    }),
  }
}
export const failedCharge = (a: { until: string | null; tier?: string; payme: boolean }): Mail => ({
  subject: 'התשלום על המנוי לא עבר · פריימליין',
  html: frame({
    title: 'התשלום על המנוי לא עבר',
    peek: 'צריך לעדכן את אמצעי התשלום כדי להמשיך ברצף.',
    body:
      text(`ניסינו לחייב את אמצעי התשלום שלכם על פריימליין ${plan(a.tier)}, והחיוב נדחה. זה קורה כשהכרטיס פג תוקף, חסום, או שאין בו יתרה מספיקה.`) +
      sum(`הגישה ל־${plan(a.tier)} פעילה עד`, a.until ? ltr(esc(a.until)) : '—') +
      text(
        a.payme
          ? 'כדי להמשיך ברצף, היכנסו לחשבון שלכם באתר ולחצו על חידוש המנוי. שם מזינים כרטיס אחר, והחיוב הקודם נעצר לבד.'
          : `כדי להמשיך ברצף, עדכנו את אמצעי התשלום ב־${ltr('PayPal')}.`,
      ) +
      button(a.payme ? `${SITE}/account` : 'https://www.paypal.com/myaccount/autopay/', a.payme ? 'תשלום בכרטיס אחר' : 'עדכון אמצעי התשלום') +
      small('ננסה לחייב שוב לבד בימים הקרובים. אם גם הניסיונות הבאים לא יעברו, המנוי ייעצר והגישה תיפסק.'),
  }),
})
export const reminder = (a: { url: string; until: string; days: number; tier?: string | null; linkDays: number }): Mail => {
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

/* ── money on paper ── */
export const receipt = (a: { amount: number; currency: string; description: string; draft: boolean; credit?: boolean; /** where to read it, when it isn't attached */ url?: string | null }): Mail => {
  const doc = a.credit ? 'מסמך הזיכוי' : 'הקבלה'
  return {
    subject: a.credit ? 'זיכוי על החזר כספי · פריימליין' : 'הקבלה שלכם · פריימליין',
    html: frame({
      title: a.credit ? 'זיכוי על החזר כספי' : 'הקבלה שלכם',
      peek: a.url ? `${doc} מחכה לכם כאן.` : `${doc} מצורפת למייל.`,
      body:
        (a.draft ? small('מסמך טיוטה, לבדיקה בלבד.') : '') +
        text(a.credit ? 'החזרנו לכם כסף, וזה המסמך על כך.' : 'תודה על התשלום.') +
        rows([['עבור', esc(a.description)]]) +
        sum(a.credit ? 'הוחזר' : 'שולם', money(a.amount, a.currency)) +
        (a.url ? button(esc(a.url), a.credit ? 'צפייה בזיכוי' : 'צפייה בקבלה') : text(`${doc} ${a.credit ? 'מצורף' : 'מצורפת'} למייל הזה כקובץ ${ltr('PDF')}.`)) +
        small(`המסמך הופק במערכת ${ltr('SUMIT')}.`),
    }),
  }
}
export const yearly = (a: { year: number; charges: { date: string; amount: number; currency: string }[]; totals: { amount: number; currency: string }[] }): Mail => ({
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

/* ── rounds of a client ── */
export const roundReady = (a: { project: string; round: number; by?: string }): Mail => ({
  subject: `הלקוח סיים: ${a.project || 'פרויקט'}, סבב ${a.round} · פריימליין`,
  html: frame({
    title: `סבב ${ltr(esc(a.round))} מוכן לתיקונים`,
    peek: `${esc(a.project)}: כל ההערות כבר בפנים.`,
    body:
      text('הלקוח סיים לרשום את כל מה שצריך לתקן. הסבב ננעל, ולא ייכנסו אליו הערות חדשות.') +
      rows([
        ['הפרויקט', esc(a.project || 'פרויקט')],
        ['הסבב', ltr(esc(a.round))],
        a.by ? ['סומן על ידי', ltr(esc(a.by))] : null,
      ]) +
      button(`${SITE}/revisions`, 'להערות של הלקוח'),
  }),
})
export const purge = (a: { trial: boolean; last: boolean; days: number; date: string }): Mail => {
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

/* ── people ── */
export const reply = (a: { name: string; subject: string; message: string; reply: string }): Mail => ({
  subject: `תשובה לפנייה שלכם · פריימליין${a.subject ? ` · ${a.subject}` : ''}`,
  html: frame({
    title: 'תשובה לפנייה שלכם',
    peek: esc(a.reply.slice(0, 110)),
    body:
      text(`${a.name ? `${esc(a.name)}, ` : ''}תודה שכתבתם לנו.`) +
      text(esc(a.reply).replace(/\n/g, '<br>')) +
      (a.message
        ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;"><tr><td class="sl mu" bgcolor="#f2f2f4" style="padding:18px 20px;border-radius:8px;background-color:#f2f2f4;font-size:15px;line-height:1.65;color:#5c5c64;"><b class="tx" style="color:#161619;">הפנייה שלכם${a.subject ? `: ${esc(a.subject)}` : ''}</b><br>${esc(a.message).replace(/\n/g, '<br>')}</td></tr></table>`
        : ''),
  }),
})
export const partnerWelcome = (a: { name: string; email: string; code: string; password: string; terms: string }): Mail => {
  const ref = `${SITE}/?ref=${encodeURIComponent(a.code)}`
  return {
    subject: 'הצטרפתם כשותפים · פריימליין',
    html: frame({
      title: 'ברוכים הבאים לתוכנית השותפים',
      peek: 'כאן הקישור שלכם ופרטי הכניסה.',
      body:
        text(`שלום ${esc(a.name)}, צירפנו אתכם כשותפים של פריימליין.`) +
        rows([
          ['קוד השותף', ltr(esc(a.code))],
          ['קישור ההפניה', `<span dir="ltr" style="word-break:break-all;">${esc(ref)}</span>`],
          ['ההסכם', esc(a.terms)],
        ]) +
        title('הכניסה לדשבורד') +
        rows([
          ['אימייל', `<span dir="ltr" style="word-break:break-all;">${esc(a.email)}</span>`],
          ['סיסמה זמנית', `<span dir="ltr" style="font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;">${esc(a.password)}</span>`],
        ]) +
        button(`${SITE}/partner`, 'כניסה לדשבורד השותפים') +
        small('בכניסה הראשונה תתבקשו להחליף את הסיסמה הזמנית ולאשר את תקנון השותפות. שמרו על פרטי הכניסה לעצמכם.'),
      foot: `${ask()}<br>${link(`${SITE}/partner`, 'דשבורד השותפים')} &nbsp;&nbsp; ${link(SITE, 'framelineapp.com')}`,
    }),
  }
}
export const partnerTerms = (a: { name: string; before: string; after: string }): Mail => ({
  subject: 'עודכן הסכם העמלה שלכם · פריימליין',
  html: frame({
    title: 'עודכן הסכם העמלה שלכם',
    body:
      text(`שלום ${esc(a.name)}, עדכנו את תנאי התגמול שלכם בתוכנית השותפים. התנאים החדשים חלים מעכשיו.`) +
      rows([
        ['עד עכשיו', `<span class="mu" style="font-weight:400;color:#6c6c74;">${esc(a.before)}</span>`],
        ['מעכשיו', esc(a.after)],
      ]) +
      text('כל מה שצברתם עד היום נשמר במלואו בדשבורד.') +
      button(`${SITE}/partner`, 'לדשבורד השותפים'),
    foot: `${ask('יש שאלה על השינוי?')}<br>${link(`${SITE}/partner`, 'דשבורד השותפים')} &nbsp;&nbsp; ${link(SITE, 'framelineapp.com')}`,
  }),
})

/** What the owner writes in the panel. Its colours are chosen there for a dark ground. */
export const newsletter = (a: { subject: string; heading: string; body: string; unsubscribe: string; extraHead?: string }): Mail => ({
  subject: a.subject,
  html: frame({
    title: esc(a.heading),
    dark: true,
    extraHead: a.extraHead,
    body: a.body,
    foot: `המייל הזה נשלח אליכם כי ביקשתם לקבל עדכונים ומבצעים. <a href="${esc(a.unsubscribe)}" target="_blank" style="color:#e8a15d;text-decoration:underline;">להסרה מרשימת התפוצה</a>`,
  }),
})
