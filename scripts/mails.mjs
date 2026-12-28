// Puts the mails (mails/kit.ts) into every file of api/ that sends them. Each file there is a
// function of its own on the server and may import nothing beside it, so it carries its copy
// between two marks. Edit the kit, then run:   node scripts/mails.mjs
// With --check it only says whether a copy is behind (tests/mails.test.ts does).
import fs from 'node:fs'

const root = new URL('..', import.meta.url)
const USED = {
  'api/paypal.ts': 'signupCode accountCode releaseCode panelCode resetPassword welcome activated switched renewed cancelled failedCharge reminder receipt yearly purge reply partnerWelcome partnerTerms newsletter',
  'api/keys/redeem.ts': 'activated',
  'api/reset-password.ts': 'resetPassword',
  'api/cron/expiry-reminders.ts': 'reminder yearly purge',
  'api/revisions.ts': 'roundReady',
}
const kit = fs.readFileSync(new URL('mails/kit.ts', root), 'utf8')
const start = kit.indexOf("const SITE = ")
const cut = kit.indexOf('/* ── codes ── */')
const base = kit.slice(start, cut).trimEnd()
const parts = Object.fromEntries(
  [...kit.slice(cut).matchAll(/((?:^const OPENS[\s\S]*?\n\}\n)?)^export const (\w+) = ([\s\S]*?)(?=\n(?:export const |const OPENS|\/\* ──|\/\*\* )|\n*$(?![\s\S]))/gm)].map((m) => [m[2], `${m[1]}const ${m[2]} = ${m[3].trimEnd()}`]),
)

let behind = 0
for (const [file, names] of Object.entries(USED)) {
  const url = new URL(file, root)
  const now = fs.readFileSync(url, 'utf8')
  const want = names.split(' ')
  for (const n of want) if (!parts[n]) throw new Error(`no mail called ${n}`)
  const inside = `${base}\n\n${want.map((n) => parts[n]).join('\n')}\nreturn { ${want.join(', ')} }`
    .replace(/^export /gm, '')
    .split('\n')
    .map((l) => l) // (kept as it is: the lines hold HTML)
    .join('\n')
  const block = `/* mails: a copy of mails/kit.ts, made by scripts/mails.mjs. Edit it there. */\nconst mails = (() => {\n${inside}\n})()\n/* /mails */`
  const marks = /\/\* mails: a copy of[\s\S]*?\/\* \/mails \*\//
  if (!marks.test(now)) throw new Error(`${file} has no place for the mails`)
  const next = now.replace(marks, () => block)
  if (next === now) continue
  behind++
  if (process.argv.includes('--check')) console.log('behind the kit:', file)
  else fs.writeFileSync(url, next), console.log('written:', file)
}
if (process.argv.includes('--check') && behind) process.exit(1)
