import { useEffect, useRef, useState } from 'react'
import { FlPage } from '../components/site/FlPage'
import { useDownload } from '../components/site/DownloadGate'
import { TOOLS, type ToolKey } from '../components/site/tools'
import { End } from '../components/home/End'
import { Scenes } from '../components/home/Scenes'
import { Turn, goToScene, useTurns } from '../components/home/Turns'
import { Underline } from '../components/home/Underline'
import { Live } from '../components/live/Live'
import { Marks } from '../components/live/Marks'
import { quiet } from '../components/live/quiet'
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

  useTurns(show, setScene)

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

  const go = (key: ToolKey) => goToScene(`tool-${key}`)

  return (
    <FlPage name="home">
      <div className="show" id="features" ref={show}>
        <Turn>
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
        </Turn>
        <Scenes />
        <Turn end>
          <End />
        </Turn>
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
    </FlPage>
  )
}
