import { useState } from 'react'
import { Megaphone } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { Switch } from '@/components/ui/Switch'
import { cn } from '@/lib/cn'
import sync from '@/assets/promo/sync.jpg'
import music from '@/assets/promo/music-editor.jpg'
import revisions from '@/assets/promo/revisions.jpg'
import deliveries from '@/assets/promo/deliveries.jpg'
import timetrack from '@/assets/promo/timetrack.jpg'

/** The offer that comes up in the app, now and then, for whoever has no plan
 *  (Promo.tsx in the app; kept in appConfig/global as `promo`). */
export type PromoTool = { on: boolean; title: string; text: string }
type When = { on: boolean; every: number; unit: 'hours' | 'days'; after: number }
export type PromoConfig = When & { basicToo: boolean; tools: Record<string, PromoTool>; big: When & { title: string; text: string } }

const TOOLS = [
  { id: 'sync', name: 'סנכרון אוטומטי', pic: sync },
  { id: 'music-editor', name: 'עריכת מוזיקה', pic: music },
  { id: 'revisions', name: 'סבבי תיקונים', pic: revisions },
  { id: 'deliveries', name: 'מסירה ללקוח', pic: deliveries },
  { id: 'timetrack', name: 'זמן עבודה', pic: timetrack },
]

export const PROMO_DEFAULT: PromoConfig = {
  on: true,
  every: 3,
  unit: 'days',
  after: 10,
  basicToo: false,
  big: { on: true, every: 14, unit: 'days', after: 10, title: 'פחות עבודה מסביב, יותר עריכה', text: 'פריימליין מרכזת במקום אחד את כל מה שקורה לפני העריכה ואחריה.' },
  tools: {
    sync: { on: true, title: 'עדיין מסנכרנים ביד?', text: 'המצלמות והמיקרופונים מסתדרים לבד לפי הסאונד, וחוזרים כטיימליין מוכן.' },
    'music-editor': { on: true, title: 'צריכים רק את השירה?', text: 'כל שיר מתפרק לשירה, תופים, בס ושאר הכלים, כל אחד בקובץ משלו.' },
    revisions: { on: true, title: 'עוד תיקון בהודעה קולית?', text: 'הלקוח עוצר את הסרטון ומסמן על הפריים. ההערה מגיעה אליכם עם הזמן המדויק.' },
    deliveries: { on: true, title: 'הלקוח לא מצליח להוריד?', text: 'שולחים קישור אחד. הוא צופה ומוריד מהטלפון או מהמחשב, בלי להירשם.' },
    timetrack: { on: true, title: 'כמה שעות עבדתם השבוע?', text: 'השעות נספרות לבד בזמן העריכה, ובסוף יש דוח מוכן ללקוח.' },
  },
}

export default function PromoCard() {
  const [c, setC] = useState(PROMO_DEFAULT)
  const [at, setAt] = useState('sync')
  const set = (p: Partial<PromoConfig>) => setC((x) => ({ ...x, ...p }))
  const big = (p: Partial<PromoConfig['big']>) => setC((x) => ({ ...x, big: { ...x.big, ...p } }))
  const tool = (id: string, p: Partial<PromoTool>) => setC((x) => ({ ...x, tools: { ...x.tools, [id]: { ...x.tools[id], ...p } } }))
  const now = c.tools[at], pic = TOOLS.find((t) => t.id === at)!.pic
  return (
    <div className="space-y-4 rounded-2xl border border-border bg-card p-4">
      <div className="flex items-center gap-3">
        <Megaphone className="h-6 w-6 shrink-0 text-primary" />
        <div className="min-w-0">
          <h3 className="text-lg font-bold font-display text-fg">פרסומות בתוכנה</h3>
          <p className="text-xs text-fg-muted">רק למי שאין לו מנוי או ניסיון פעיל. אף פעם לא שתיים באותו יום, ולא באמצע עבודה.</p>
        </div>
      </div>

      <Kind name="על כל החלון" about="מציעה את פריימליין עצמה, וכל הכלים מתחלפים בה" on={c.big.on} onOn={(on) => big({ on })}>
        <div className="grid items-start gap-5 lg:grid-cols-[1fr_330px]">
          <div className="space-y-3">
            <Pace when={c.big} set={big} />
            <Input value={c.big.title} maxLength={48} onChange={(e) => big({ title: e.target.value })} aria-label="כותרת" className="h-9 text-sm" />
            <Words value={c.big.text} onChange={(text) => big({ text })} />
          </div>
          <div aria-label="כך זה ייראה" className="flex h-[186px] overflow-hidden rounded-2xl bg-[#2b2b2f] text-start shadow-xl ring-1 ring-[#5a5a61]">
            <div className="flex w-[150px] shrink-0 flex-col px-3.5 pb-3.5 pt-4">
              <div className="break-words text-[14px] font-semibold leading-tight text-white [text-wrap:balance]">{c.big.title}</div>
              <p className="mt-1.5 line-clamp-4 flex-1 break-words text-[10.5px] leading-relaxed text-[#cfcfd4]">{c.big.text}</p>
              <span className="self-start rounded-md bg-[#e8a15d] px-2.5 py-1 text-[10px] font-semibold text-[#1f1f22]">7 ימי ניסיון חינם</span>
            </div>
            <div className="relative min-w-0 flex-1">
              <img src={sync} alt="" className="h-full w-full object-cover" />
              <span className="absolute inset-y-0 right-0 w-14 bg-gradient-to-l from-[#2b2b2f] to-transparent" />
            </div>
          </div>
        </div>
      </Kind>

      <Kind name="מעל טאב" about="הזמנה קטנה להכיר כלי אחד, כל פעם אחר" on={c.on} onOn={(on) => set({ on })}>
        <div className="grid items-start gap-5 lg:grid-cols-[1fr_330px]">
          <div className="space-y-3">
            <Pace when={c} set={set} />
            <label className="flex cursor-pointer items-center gap-2.5 text-sm text-fg">
              <Switch checked={c.basicToo} onCheckedChange={(basicToo) => set({ basicToo })} />
              גם למסלול Basic, רק על סנכרון
            </label>
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
              {TOOLS.map((t) => {
                const x = c.tools[t.id], open = at === t.id
                return (
                  <li key={t.id} className={cn(open && 'bg-bg-elevated')}>
                    <div className="flex items-center gap-3 px-3 py-2.5">
                      <Switch checked={x.on} onCheckedChange={(on) => tool(t.id, { on })} aria-label={t.name} />
                      <button type="button" onClick={() => setAt(t.id)} className={cn('flex min-w-0 flex-1 items-baseline gap-3 text-start', !x.on && 'opacity-50')}>
                        <b className="shrink-0 text-sm font-semibold text-fg">{t.name}</b>
                        {!open && <span className="truncate text-xs text-fg-muted">{x.title}</span>}
                      </button>
                    </div>
                    {open && (
                      <div className="space-y-2 px-3 pb-3">
                        <Input value={x.title} maxLength={40} onChange={(e) => tool(t.id, { title: e.target.value })} aria-label="כותרת" className="h-9 text-sm" />
                        <Words value={x.text} onChange={(text) => tool(t.id, { text })} />
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
          <div aria-label="כך זה ייראה" className="overflow-hidden rounded-2xl bg-[#36363c] text-start shadow-xl ring-1 ring-[#5a5a61]">
            <div className="relative">
              <img src={pic} alt="" className="block w-full" />
              <span className="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-[#36363c] to-transparent" />
            </div>
            <div className="px-5 pb-4 pt-2">
              <div className="break-words text-[17px] font-semibold leading-tight text-white">{now.title}</div>
              <p className="mt-1.5 break-words text-[13px] leading-relaxed text-[#cfcfd4]">{now.text}</p>
              <div className="mt-3 flex items-center gap-4 text-[13px]">
                <span className="rounded-lg bg-[#e8a15d] px-4 py-2 font-semibold text-[#1f1f22]">7 ימי ניסיון חינם</span>
                <span className="text-[#cfcfd4]">להציץ בכלי</span>
              </div>
            </div>
          </div>
        </div>
      </Kind>

      <Button>שמירה</Button>
    </div>
  )
}

function Kind({ name, about, on, onOn, children }: { name: string; about: string; on: boolean; onOn: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-border p-4">
      <div className="flex items-center gap-3">
        <Switch checked={on} onCheckedChange={onOn} aria-label={name} />
        <div className="min-w-0 flex-1">
          <h4 className="text-sm font-bold text-fg">{name}</h4>
          <p className="text-xs text-fg-muted">{about}</p>
        </div>
        <Button variant="ghost" className="shrink-0 text-xs">הצגה עכשיו אצלי</Button>
      </div>
      <div className={cn('mt-4', !on && 'pointer-events-none opacity-45')}>{children}</div>
    </section>
  )
}

const NUMBER = 'h-8 w-14 px-1 text-center text-sm [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none'
function Pace({ when, set }: { when: When; set: (p: Partial<When>) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm text-fg">
      <span className="flex items-center gap-2">
        פעם ב־
        <Input type="number" min={1} value={when.every} onChange={(e) => set({ every: Math.max(1, Number(e.target.value) || 1) })} dir="ltr" className={NUMBER} />
        <SegmentedControl value={when.unit} onChange={(unit) => set({ unit })} options={[{ value: 'hours', label: 'שעות' }, { value: 'days', label: 'ימים' }]} />
      </span>
      <span className="flex items-center gap-2">
        ורק אחרי
        <Input type="number" min={0} value={when.after} onChange={(e) => set({ after: Math.max(0, Number(e.target.value) || 0) })} dir="ltr" className={NUMBER} />
        דקות מהפתיחה
      </span>
    </div>
  )
}

function Words({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return <textarea value={value} maxLength={120} rows={2} onChange={(e) => onChange(e.target.value)} aria-label="טקסט" className="w-full resize-none rounded-lg border border-border bg-bg px-3 py-2 text-sm text-fg outline-none focus:border-primary" />
}
