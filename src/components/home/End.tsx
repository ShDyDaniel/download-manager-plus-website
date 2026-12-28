import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { random, type Paint } from '../live/fileArt'
import { photos, reel } from '../live/photos'
import { quiet } from '../live/quiet'
import { Marks } from '../live/Marks'
import { useDownload } from '../site/DownloadGate'
import { tierPrice, type Tier } from '../../lib/tiers'
import { useLiveTiers } from '../../lib/liveTiers'
import { Underline } from './Underline'
import '../../styles/pages/end.css'

/**
 * The end of the home page: what there is to know before a download, as the tracks of a
 * timeline. What it works beside, where it runs, what never leaves the computer, what does,
 * and what it costs, each a track with its clips. A playhead goes over them once.
 * Styles: .finale in src/styles/pages/end.css.
 */

/** What is seen in the body of a clip: frames of a film, or a sound. */
function Art({ film, ink, seed }: { film?: number; ink?: string; seed: number }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const el = ref.current!, c = el.getContext('2d')!
    let gone = false
    const paint = async () => {
      const w = el.clientWidth, h = el.clientHeight, d = Math.min(3, devicePixelRatio)
      if (!w || !h) return
      const look = film === undefined ? sound(ink!) : reel((await photos())[film])
      if (gone) return
      el.width = Math.round(w * d)
      el.height = Math.round(h * d)
      c.setTransform(d, 0, 0, d, 0, 0)
      look(c, w, h, seed)
    }
    let size: ResizeObserver | null = null
    const near = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return
      near.disconnect()
      size = new ResizeObserver(() => void paint())
      size.observe(el)
    }, { rootMargin: '60% 0px' })
    near.observe(el)
    return () => {
      gone = true
      near.disconnect()
      size?.disconnect()
    }
  }, [film, ink, seed])
  return <canvas ref={ref} aria-hidden />
}

/** Talk or music in one colour, a line for every dot of the screen. */
const sound = (ink: string): Paint => (c, w, h, seed) => {
  const rnd = random(seed * 7919 + 11)
  c.clearRect(0, 0, w, h)
  let loud = 0.4, to = 0.6
  const tall: number[] = []
  for (let x = 0; x < w; x++) {
    if (rnd() < 0.055) to = rnd() < 0.24 ? 0.06 : 0.3 + rnd() * 0.7
    loud += (to - loud) * 0.2
    tall.push(Math.max(0.02, loud * (0.5 + rnd() * 0.5)))
  }
  c.fillStyle = ink
  for (const [part, see] of [[0.42, 0.55], [0.22, 1]]) {
    c.globalAlpha = see
    tall.forEach((v, x) => c.fillRect(x, h / 2 - v * h * part, 1, v * h * part * 2))
  }
  c.globalAlpha = 1
}

const Track = ({ name, children }: { name: string; children: ReactNode }) => (
  <div className="track">
    <h3>{name}</h3>
    <div className="clips">{children}</div>
  </div>
)
const En = ({ children }: { children: ReactNode }) => <bdi dir="ltr">{children}</bdi>

export function End() {
  const { requestDownload } = useDownload()
  const tiers = useLiveTiers()
  const month = (tier: Tier) => {
    const v = tiers ? Math.round((tierPrice(tiers[tier], 'yearly').effective / 12) * 100) / 100 : 0
    return v > 0 ? `₪${Number.isInteger(v) ? v : v.toFixed(2)}` : null
  }
  const ref = useRef<HTMLElement>(null)
  const [state, setState] = useState('')
  useEffect(() => {
    if (quiet()) return
    setState('wait')
    const see = new IntersectionObserver(([e]) => e.isIntersecting && (setState('on'), see.disconnect()), { rootMargin: '0px 0px -45% 0px' })
    see.observe(ref.current!)
    return () => see.disconnect()
  }, [])
  return (
    <section ref={ref} className={`finale ${state}`}>
      <Marks />
      <div className="words">
        <h2>
          מתחילים{' '}
          <span className="one">
            בחינם
            <Underline />
          </span>
        </h2>
        <div>
          <p>בלי הגבלת זמן, ובעברית. מי שצריך יותר עובר למסלול בתשלום.</p>
          <button type="button" className="btn btn-p btn-lg" onClick={() => requestDownload()}>
            הורדה חינם
          </button>
        </div>
      </div>
      <div className="tracks">
        <Track name="עובדת לצד">
          <div className="clip" style={{ flexGrow: 5 }}>
            <b>
              <En>DaVinci Resolve</En>
            </b>
            <Art film={3} seed={1} />
          </div>
          <div className="clip" style={{ flexGrow: 4 }}>
            <b>
              <En>Premiere Pro</En>
            </b>
            <Art film={9} seed={2} />
          </div>
        </Track>
        <Track name="רצה על">
          <div className="clip" style={{ flexGrow: 3.4 }}>
            <b>
              <En>Mac</En>
            </b>
            <Art film={6} seed={3} />
          </div>
          <div className="clip" style={{ flexGrow: 5.1 }}>
            <b>
              <En>Windows</En>
            </b>
            <Art film={12} seed={4} />
          </div>
        </Track>
        <Track name="נשאר במחשב שלכם">
          <div className="clip a" style={{ flexGrow: 3.6 }}>
            <b>תמלול</b>
            <Art ink="#7fb9e2" seed={5} />
          </div>
          <div className="clip b" style={{ flexGrow: 3 }}>
            <b>סנכרון</b>
            <Art ink="#86c393" seed={6} />
          </div>
          <div className="clip c" style={{ flexGrow: 2.4 }}>
            <b>עריכת מוזיקה</b>
            <Art ink="#d9c069" seed={7} />
          </div>
        </Track>
        <Track name="עולה לענן">
          <div className="clip whole" style={{ flexGrow: 2.7 }}>
            <b>רק מה ששולחים ללקוח</b>
            <Art film={14} seed={8} />
          </div>
          <i className="none" style={{ flexGrow: 6.3 }} />
        </Track>
        <Track name="המחיר">
          <div className="clip free" style={{ flexGrow: 3.3 }}>
            <b>חינם</b>
            <span>
              <strong>₪0</strong> בלי הגבלת זמן
            </span>
          </div>
          {(['basic', 'pro', 'ultra'] as const).map((t) => (
            <Link key={t} className="clip paid" to="/buy" style={{ flexGrow: 1.9 }}>
              <b>
                <En>{t[0].toUpperCase() + t.slice(1)}</En>
              </b>
              <span>
                {month(t) ? (
                  <>
                    <strong>{month(t)}</strong> לחודש
                  </>
                ) : (
                  'מה כלול'
                )}
              </span>
            </Link>
          ))}
        </Track>
        <div className="sweep" aria-hidden>
          <i />
        </div>
      </div>
      <p className="fine">
        המחירים לחודש, בתשלום שנתי.{' '}
        <Link className="link" to="/buy">
          מה כלול בכל מסלול
        </Link>
      </p>
    </section>
  )
}
