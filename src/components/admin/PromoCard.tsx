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
export type PromoConfig = { on: boolean; every: number; unit: 'hours' | 'days'; after: number; basicToo: boolean; tools: Record<string, PromoTool> }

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
  const tool = (id: string, p: Partial<PromoTool>) => setC((x) => ({ ...x, tools: { ...x.tools, [id]: { ...x.tools[id], ...p } } }))
  const now = c.tools[at], pic = TOOLS.find((t) => t.id === at)!.pic
  return (
    <div className="space-y-4 rounded-2xl border border-border bg-card p-4">
      <div className="flex items-center gap-3">
        <Megaphone className="h-6 w-6 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <h3 className="text-lg font-bold font-display text-fg">פרסומות בתוכנה</h3>
          <p className="text-xs text-fg-muted">מדי פעם עולה מעל אחד הטאבים הזמנה להכיר אותו. מי שיש לו מנוי או ניסיון פעיל לא רואה אותה.</p>
        </div>
        <Switch checked={c.on} onCheckedChange={(on) => set({ on })} aria-label="פרסומות בתוכנה" />
      </div>

      <div className={cn('space-y-4', !c.on && 'pointer-events-none opacity-45')}>
        <div className="flex flex-wrap items-center gap-x-8 gap-y-3 rounded-xl border border-border bg-bg-elevated px-4 py-3 text-sm text-fg">
          <span className="flex items-center gap-2">
            פרסומת אחת כל
            <Input type="number" min={1} value={c.every} onChange={(e) => set({ every: Math.max(1, Number(e.target.value) || 1) })} dir="ltr" className="h-8 w-14 px-1 text-center text-sm [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" />
            <SegmentedControl value={c.unit} onChange={(unit) => set({ unit })} options={[{ value: 'hours', label: 'שעות' }, { value: 'days', label: 'ימים' }]} />
          </span>
          <span className="flex items-center gap-2">
            ורק אחרי
            <Input type="number" min={0} value={c.after} onChange={(e) => set({ after: Math.max(0, Number(e.target.value) || 0) })} dir="ltr" className="h-8 w-14 px-1 text-center text-sm [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" />
            דקות מהפתיחה
          </span>
          <label className="flex cursor-pointer items-center gap-2.5">
            <Switch checked={c.basicToo} onCheckedChange={(basicToo) => set({ basicToo })} />
            גם למסלול Basic, על סנכרון
          </label>
        </div>

        <div className="grid items-start gap-5 lg:grid-cols-[1fr_330px]">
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
                      <textarea value={x.text} maxLength={120} rows={2} onChange={(e) => tool(t.id, { text: e.target.value })} aria-label="טקסט" className="w-full resize-none rounded-lg border border-border bg-bg px-3 py-2 text-sm text-fg outline-none focus:border-primary" />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>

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
      </div>

      <div className="flex items-center gap-3">
        <Button>שמירה</Button>
        <Button variant="ghost">הצגה עכשיו בתוכנה שלי</Button>
      </div>
    </div>
  )
}
