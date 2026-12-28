import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { FlPage } from '../components/site/FlPage'
import { useDownload } from '../components/site/DownloadGate'
import { TOOLS, type ToolKey } from '../components/site/tools'
import { Scenes } from '../components/home/Scenes'
import { Underline } from '../components/home/Underline'
import { Live } from '../components/live/Live'
import { Marks } from '../components/live/Marks'
import { quiet } from '../components/live/quiet'
import { tierPrice, type Tier } from '../lib/tiers'
import { useLiveTiers } from '../lib/liveTiers'
import '../styles/pages/home.css'

/**
 * Home page. The app's own tab bar stays at the bottom of the screen for the whole page and
 * leads through it: every tab is a scene, in the order of the work (components/home/Scenes.tsx).
 * Until the page is scrolled the tools take turns behind the title.
 */

/** How long a tool stays behind the title, in ms. */
const STAY = 7000

export function HomePage() {
  const { requestDownload } = useDownload()
  const show = useRef<HTMLDivElement>(null)
  const bar = useRef<HTMLElement>(null)
  /** The scene in the middle of the screen; null is the opening. */
  const [scene, setScene] = useState<ToolKey | null>(null)
  const [turn, setTurn] = useState(3)
  const on = scene ?? TOOLS[turn].key

  useEffect(() => {
    const see = new IntersectionObserver(
      (all) => all.forEach((e) => e.isIntersecting && setScene(((e.target as HTMLElement).dataset.tool as ToolKey) ?? null)),
      { rootMargin: '-50% 0px -50% 0px' },
    )
    show.current!.querySelectorAll('[data-tool],.opening').forEach((s) => see.observe(s))
    return () => see.disconnect()
  }, [])

  // The tools take turns. A pointer on the bar holds the turn, and it goes on from where it was.
  const held = useRef(false)
  const went = useRef(0)
  useEffect(() => {
    if (scene || quiet()) return
    const id = window.setInterval(() => {
      if (held.current || document.hidden) return
      went.current += 250
      if (went.current < STAY) return
      went.current = 0
      setTurn((i) => (i + 1) % TOOLS.length)
    }, 250)
    return () => window.clearInterval(id)
  }, [scene])

  // On a phone the bar is wider than the screen: the tab that is on stays in sight.
  useEffect(() => {
    const el = bar.current!
    const tab = el.children[TOOLS.findIndex((t) => t.key === on)] as HTMLElement
    if (el.scrollWidth <= el.clientWidth) return
    const to = tab.getBoundingClientRect().left + tab.offsetWidth / 2 - el.clientWidth / 2
    el.scrollBy({ left: to, behavior: quiet() ? 'auto' : 'smooth' })
  }, [on])

  const go = (key: ToolKey) =>
    document.getElementById(`tool-${key}`)?.scrollIntoView({ behavior: quiet() ? 'auto' : 'smooth', block: 'start' })

  return (
    <FlPage name="home">
      <div className="show" id="features" ref={show}>
        <div className="opening cut">
          <Marks />
          <Live tool={TOOLS[turn].key} />
          <div className="title">
            <h1>
              כל מה
              <br />
              שמסביב לעריכה
              <br />
              בתוכנה{' '}
              <span className="one">
                אחת
                <Underline />
              </span>
            </h1>
            <div>
              <button type="button" className="btn btn-p btn-lg" onClick={() => requestDownload()}>
                הורדה חינם
              </button>
              <p>שבעה ימי ניסיון, בלי כרטיס אשראי</p>
            </div>
          </div>
        </div>
        <Scenes />
        <nav
          ref={bar}
          className="bar"
          aria-label="הכלים של פריימליין"
          onPointerEnter={() => (held.current = true)}
          onPointerLeave={() => (held.current = false)}
        >
          {TOOLS.map((t) => (
            <button key={t.key} type="button" aria-current={t.key === on ? 'true' : undefined} onClick={() => go(t.key)}>
              <t.icon size={21} />
              <span>{t.label}</span>
            </button>
          ))}
        </nav>
      </div>
      <Last />
    </FlPage>
  )
}

/** Where it runs, what it costs, and the way in: said, and not laid out as a table. */
function Last() {
  const { requestDownload } = useDownload()
  const tiers = useLiveTiers()
  const month = (tier: Tier) => {
    const v = tiers ? Math.round((tierPrice(tiers[tier], 'yearly').effective / 12) * 100) / 100 : 0
    return v > 0 ? `₪${Number.isInteger(v) ? v : v.toFixed(2)}` : null
  }
  const [basic, pro, ultra] = [month('basic'), month('pro'), month('ultra')]
  return (
    <div className="wrap ending">
      <p>
        עובדת לצד <bdi dir="ltr">DaVinci Resolve</bdi> ו־<bdi dir="ltr">Premiere Pro</bdi>, על <bdi dir="ltr">Mac</bdi> ועל{' '}
        <bdi dir="ltr">Windows</bdi>, בעברית. התמלול, הסנכרון והמוזיקה רצים על המחשב שלכם, ולענן עולה רק מה שאתם שולחים ללקוח.
      </p>
      <p>
        אפשר לעבוד בחינם בלי הגבלת זמן.{' '}
        {basic && pro && ultra ? (
          <>
            מי שצריך יותר משלם <b>{basic}</b> לחודש על <bdi dir="ltr">Basic</bdi>, <b>{pro}</b> על <bdi dir="ltr">Pro</bdi> או{' '}
            <b>{ultra}</b> על <bdi dir="ltr">Ultra</bdi>, בתשלום שנתי.{' '}
          </>
        ) : (
          <>מי שצריך יותר בוחר אחד משלושה מסלולים. </>
        )}
        <Link className="link" to="/buy">
          מה כלול בכל אחד
        </Link>
      </p>
      <button type="button" className="btn btn-p btn-lg" onClick={() => requestDownload()}>
        הורדה חינם
      </button>
    </div>
  )
}
