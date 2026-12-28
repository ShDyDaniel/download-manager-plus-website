import { useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { FlipClock } from '../live/Flip'
import { Live } from '../live/Live'
import { Marks } from '../live/Marks'
import { quiet } from '../live/quiet'
import { photoUrl } from '../live/photos'
import { useNarrow } from './narrow'
import { steadyHeight } from './steady'
import { PhoneLink } from './PhoneLink'
import { Picker } from './Picker'
import { Timeline } from './Timeline'
import { InTurn, Turn } from './Turns'
import type { ToolKey } from '../site/tools'
import '../../styles/flip.css'
import '../../styles/scenes.css'

/**
 * The ten tools of the home page. No scene tells about a tool: each one is the tool at its
 * work, so no two are built alike. A quote that the visitor fills, files that fall into
 * folders, a timeline that falls into place under the playhead, a caption that says what
 * captions do. Styles: src/styles/pages/home.css.
 */

const L = ({ children }: { children: ReactNode }) => <bdi dir="ltr">{children}</bdi>
const shekels = (n: number) => `₪${n.toLocaleString('en-US')}`

function Scene({ tool, className = '', children }: { tool: ToolKey; className?: string; children: ReactNode }) {
  const inside = useContext(InTurn)
  return (
    <section id={inside ? undefined : `tool-${tool}`} data-tool={tool} className={`scene s-${tool} ${className}`}>
      {children}
    </section>
  )
}

/** Whether it was reached; it stays so. */
function useReached<T extends HTMLElement>(margin = '-30% 0px') {
  const ref = useRef<T>(null)
  const [reached, setReached] = useState(false)
  useEffect(() => {
    const see = new IntersectionObserver(([e]) => e.isIntersecting && (setReached(true), see.disconnect()), { rootMargin: margin })
    see.observe(ref.current!)
    return () => see.disconnect()
  }, [margin])
  return [ref, reached] as const
}

/* ── a quote ─────────────────────────────────────────────────────────────── */
const ITEMS: [string, number][] = [
  ['יום צילום', 2500],
  ['צילום רחפן', 1000],
  ['עריכה, 3 דקות', 1050],
  ['תיקון צבע מתקדם', 240],
  ['כתוביות', 60],
]
function Quote() {
  const [on, setOn] = useState([true, false, true, false, true])
  const sum = ITEMS.reduce((a, [, price], i) => a + (on[i] ? price : 0), 0)
  const vat = Math.round(sum * 0.18)
  const flip = (i: number) => setOn((s) => s.map((v, k) => (k === i ? !v : v)))
  const narrow = useNarrow()
  if (narrow)
    // On a phone the sheet is the scene: it fills the width, and what the project includes is
    // ticked on the sheet itself.
    return (
      <Scene tool="quotes">
        <Marks />
        <div className="words">
          <h2>הצעת מחיר מסודרת ללקוח</h2>
          <p>המחירון כבר מכיר את השוק בישראל, ואם לא בטוחים כמה לבקש, יש יועץ. מסמנים מה כולל הפרויקט, והמסמך נכתב לבד ומוכן לשליחה. נסו:</p>
        </div>
        <div className="sheet">
          <div className="top">
            <b>סטודיו גליל</b>
            <span>הצעת מחיר לצימר בגליל</span>
          </div>
          <div className="rows">
            {ITEMS.map(([name, price], i) => (
              <label key={name}>
                <input type="checkbox" checked={on[i]} onChange={() => flip(i)} />
                <span>{name}</span>
                <L>{shekels(price)}</L>
              </label>
            ))}
          </div>
          <div className="sum" aria-live="polite">
            <span>
              סה״כ לתשלום
              <small>
                כולל מע״מ <L>18%</L>
              </small>
            </span>
            <L>{shekels(sum + vat)}</L>
          </div>
        </div>
      </Scene>
    )
  return (
    <Scene tool="quotes">
      <Marks />
      <div className="words">
        <h2>הצעת מחיר מסודרת ללקוח</h2>
        <p>המחירון כבר מכיר את השוק בישראל, ואם לא בטוחים כמה לבקש, יש יועץ. מסמנים מה כולל הפרויקט, והמסמך נכתב לבד ומוכן לשליחה. נסו:</p>
        <div className="picks">
          {ITEMS.map(([name], i) => (
            <label key={name}>
              <input type="checkbox" checked={on[i]} onChange={() => flip(i)} />
              {name}
            </label>
          ))}
        </div>
      </div>
      <div className="paper" aria-live="polite">
        <div className="top">
          <div>
            <b>סטודיו גליל</b>
            <span>הצעת מחיר</span>
          </div>
          <span>
            תאריך <L>28.12.2026</L>
          </span>
        </div>
        <span>לכבוד</span>
        <strong>צימר בגליל</strong>
        <ul>
          {ITEMS.map(([name, price], i) => (
            <li key={name} className={on[i] ? undefined : 'out'} aria-hidden={!on[i]}>
              <div>
                <span>{name}</span>
                <L>{shekels(price)}</L>
              </div>
            </li>
          ))}
        </ul>
        <div className="vat">
          <span>
            מע״מ <L>18%</L>
          </span>
          <L>{shekels(vat)}</L>
        </div>
        <div className="sum">
          <span>סה״כ לתשלום</span>
          <L>{shekels(sum + vat)}</L>
        </div>
      </div>
    </Scene>
  )
}

/* ── files that find their folder ────────────────────────────────────────── */
function Sorted() {
  return (
    <Scene tool="downloads" className="wide cut">
      <Marks />
      <Live tool="downloads" />
      <div className="words">
        <h2>כל קובץ הולך למקום שלו</h2>
        <p>
          מוזיקה, סאונד אפקט, סרטון או תמונה שמורידים נכנסים אוטומטית לתיקייה הנכונה של הפרויקט. ככה שהכול מסודר ונמצא במקום.
        </p>
      </div>
    </Scene>
  )
}

/* ── a link ──────────────────────────────────────────────────────────────── */
function Linked() {
  const narrow = useNarrow()
  const words = (
    <div className="words">
      <h2>מורידים סרטונים, סאונדים, או&nbsp;תיקיות שלמות&nbsp;בדרייב</h2>
      <p>
        סרטון שלם, קטע ממנו או רק הסאונד, וגם תיקיות שלמות מ־<L>Google Drive</L>. מורידים רק מה שיש לכם זכות להשתמש בו.
      </p>
    </div>
  )
  return (
    <Scene tool="youtube" className="lined">
      <Marks />
      {narrow ? (
        <PhoneLink words={words} />
      ) : (
        <>
          {words}
          <Picker />
        </>
      )}
    </Scene>
  )
}

/* ── the timeline, before and after, under the playhead ──────────────────── */
export function Synced({ title = 'מערכת סנכרון מתקדמת', children }: { title?: string; children?: ReactNode }) {
  const inside = useContext(InTurn)
  const track = useRef<HTMLElement>(null)
  const paint = useRef<((at: number) => void) | null>(null)
  useEffect(() => {
    const el = track.current!
    let frame = 0
    const move = () => {
      frame = 0
      const box = el.getBoundingClientRect()
      const high = steadyHeight()
      const way = Math.max(1, box.height - high)
      const at = Math.min(1, Math.max(0, (-box.top + high * 0.16) / (way * 0.92)))
      el.style.setProperty('--at', String(at))
      paint.current?.(at)
    }
    const on = () => (frame ||= requestAnimationFrame(move))
    move()
    window.addEventListener('scroll', on, { passive: true })
    window.addEventListener('resize', on)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', on)
      window.removeEventListener('resize', on)
    }
  }, [])
  return (
    <section id={inside ? undefined : 'tool-sync'} data-tool="sync" className="scene s-sync" ref={track}>
      <div className="hold">
        {inside && <Marks />}
        <div className="words">
          <h2>{title}</h2>
          <p>
            {children ?? (
              <>
                פריימליין מסנכרנת את כל המצלמות והמיקרופונים, ומחזירה לתוכנת העריכה טיימליין שבו הכול במקום.{' '}
                <Link className="link" to="/sync">
                  איך זה עובד
                </Link>
              </>
            )}
          </p>
        </div>
        <div className="line">
          <Timeline paint={paint} />
          <i />
        </div>
      </div>
    </section>
  )
}

/* ── a caption that says what captions do ────────────────────────────────── */
const SAID = ['התמלול רץ על המחשב שלכם,', 'והכתוביות נכנסות לטיימליין,', 'כל אחת בזמן שלה.']
function Captioned() {
  const [ref, reached] = useReached<HTMLDivElement>()
  const [at, setAt] = useState(0)
  useEffect(() => {
    if (!reached || quiet()) return
    const id = window.setInterval(() => !document.hidden && setAt((i) => (i + 1) % SAID.length), 2300)
    return () => window.clearInterval(id)
  }, [reached])
  return (
    <Scene tool="transcribe" className="wide">
      <Marks />
      <Live tool="transcribe" />
      <div className="film" ref={ref} style={{ backgroundImage: `url(${photoUrl('kitchen')})` }}>
        <p aria-hidden>{SAID[at]}</p>
      </div>
      <div className="words">
        <h2>מערכת כתוביות חכמה</h2>
        <p>
          <span className="sr">{SAID.join(' ')} </span>
          מערכת תמלול מתקדמת שמבינה הקשרים ומחלקת את הכתוביות בדיוק במקום, וגם יודעת לתזמן בצורה מדויקת את הכתוביות.
        </p>
      </div>
    </Scene>
  )
}

/* ── one song, taken apart ───────────────────────────────────────────────── */
function Split() {
  return (
    <Scene tool="music" className="wide low">
      <Marks />
      <Live tool="music" />
      <div className="words">
        <h2>הפרדת ערוצים לכל שיר או מוזיקה</h2>
        <p>
          מורידים את השירה מתחת לקריינות, או משאירים תופים ובס לחתוך עליהם.{' '}
          <Link className="link" to="/music">
            עוד על עריכת מוזיקה
          </Link>
        </p>
      </div>
    </Scene>
  )
}

/* ── files that come out lighter ─────────────────────────────────────────── */
function Lighter() {
  return (
    <Scene tool="convert" className="wide">
      <Marks />
      <Live tool="convert" clear={useRef(null)} />
      <div className="words">
        <h2>אותה איכות, הרבה פחות משקל</h2>
        <p>הכיווץ מוצא לבד את המשקל הנמוך ביותר בלי לפגוע באיכות עצמה. כיווץ ופירמוט קבצים בקלות ובמהירות.</p>
      </div>
    </Scene>
  )
}

/* ── the client's notes, on the frame itself ─────────────────────────────── */
const NOTES: { at: string; part: number; photo: string; text: string; mark?: CSSProperties; voice?: boolean; done?: boolean }[] = [
  { at: '0:07', part: 7, photo: 'coffee', text: 'הלקוח פותח קישור בדפדפן, גם בטלפון, ורואה את הסרטון. בלי להירשם.', done: true },
  { at: '0:31', part: 30, photo: 'surf', text: 'עוצר על הפריים, מקיף מה שמפריע לו וכותב.', mark: { left: '44%', top: '20%', width: '27%' } },
  { at: '0:58', part: 56, photo: 'dance', text: 'אין לו כוח לכתוב? הוא מקליט.', voice: true },
  { at: '1:14', part: 72, photo: 'proposal', text: 'אתם מסמנים מה טופל, ומעלים סבב חדש לאותו קישור.', done: true },
]
export function Marked({ more }: { /** leads to the page of the tool */ more?: boolean }) {
  const [at, setAt] = useState(1)
  const note = NOTES[at]
  const said = useRef<HTMLDivElement>(null)
  return (
    <Scene tool="revisions" className="lined">
      <Live tool="revisions" calm clear={said} />
      <div className="player">
        <div className="film" key={note.photo} style={{ backgroundImage: `url(${photoUrl(note.photo)})` }}>
          {note.mark && (
            <svg className="drawn" viewBox="0 0 100 100" style={note.mark} aria-hidden>
              <path d="M58 5C26 1 3 22 4 52s26 46 54 43 41-25 38-52S72 3 44 8" pathLength={1} />
            </svg>
          )}
          {note.voice && (
            <div className="voice" aria-hidden>
              {Array.from({ length: 34 }, (_, i) => (
                <i key={i} style={{ height: `${18 + Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.6)) * 78}%` }} />
              ))}
            </div>
          )}
        </div>
        <div className="scrub">
          <i style={{ width: `${note.part}%` }} />
          {NOTES.map((n, i) => (
            <button key={n.at} type="button" style={{ left: `${n.part}%` }} aria-pressed={i === at} aria-label={`הערה ב־${n.at}`} onClick={() => setAt(i)}>
              {i + 1}
            </button>
          ))}
        </div>
      </div>
      <div className="words" ref={said}>
        <h2>{more ? 'מערכת סבבי\u00a0תיקונים' : 'הלקוח מצייר על הפריים'}</h2>
        <ul>
          {NOTES.map((n, i) => (
            <li key={n.at}>
              <button type="button" aria-pressed={i === at} onClick={() => setAt(i)}>
                <span className={n.done ? 'box done' : 'box'} aria-hidden />
                <L>{n.at}</L>
                <span>{n.text}</span>
              </button>
            </li>
          ))}
        </ul>
        {more && (
          <Link className="link" to="/collab" data-clear="">
            עוד על סבבי תיקונים ומסירה
          </Link>
        )}
      </div>
    </Scene>
  )
}

/* ── the finished film, on every screen ──────────────────────────────────── */
export function Handed() {
  return (
    <Scene tool="deliveries" className="wide cut left">
      <Marks />
      <Live tool="deliveries" />
      <div className="words">
        <h2>קישור אחד, והסרטון אצלו</h2>
        <p>הלקוח צופה ומוריד מכל מכשיר. אתם קובעים מתי הקישור נסגר, ואם צריך סיסמה.</p>
      </div>
    </Scene>
  )
}

/* ── the hours, counted here too ─────────────────────────────────────────── */
function Timed() {
  const [sec, setSec] = useState(() => performance.now() / 1000)
  const [ref, reached] = useReached<HTMLDivElement>('0px')
  useEffect(() => {
    if (!reached) return
    const tick = () => setSec(performance.now() / 1000)
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [reached])
  const said = useRef<HTMLDivElement>(null)
  return (
    <Scene tool="timetrack" className="wide">
      <Live tool="timetrack" clear={said} calm />
      <div className="words" ref={said}>
        <div data-clear="" ref={ref}>
          <FlipClock sec={sec} />
          <h2>זה הזמן שאתם כבר כאן</h2>
          <p>ככה פריימליין סופרת גם את העריכה: לבד, לכל פרויקט בנפרד. ככה שתדעו תמיד כמה זמן עבדתם על כל פרויקט וכמה אתם באמת צריכים לגבות בפרויקט הבא.</p>
        </div>
      </div>
    </Scene>
  )
}

export function Scenes() {
  return (
    <>
      <Turn tool="quotes">
        <Quote />
      </Turn>
      <Turn tool="downloads">
        <Sorted />
      </Turn>
      <Turn tool="youtube">
        <Linked />
      </Turn>
      <Turn tool="sync">
        <Synced />
      </Turn>
      <Turn tool="transcribe">
        <Captioned />
      </Turn>
      <Turn tool="music">
        <Split />
      </Turn>
      <Turn tool="convert">
        <Lighter />
      </Turn>
      <Turn tool="revisions">
        <Marked more />
      </Turn>
      <Turn tool="deliveries">
        <Handed />
      </Turn>
      <Turn tool="timetrack">
        <Timed />
      </Turn>
    </>
  )
}
