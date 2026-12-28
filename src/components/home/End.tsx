import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { quiet } from '../live/quiet'
import { useDownload } from '../site/DownloadGate'
import { Check } from '../site/icons'
import { TIER_DEVICE_SEATS, tierPrice, type Tier, type TierConfig } from '../../lib/tiers'
import { useLiveTiers } from '../../lib/liveTiers'
import { Underline } from './Underline'
import '../../styles/pages/end.css'

/**
 * The end of the home page: the whole window cut into the four ways to work with the app, on
 * the slant that goes through the page. The free one is most of it and the only thing here in
 * full colour. Prices and quantities are the ones of the admin panel, as on /buy, and pressing
 * a plan chooses it there (?choose=).
 * Styles: .slices in src/styles/pages/end.css.
 */
const PAID: { key: Exclude<Tier, 'free'>; name: string; has: (c: TierConfig) => ReactNode[] }[] = [
  { key: 'basic', name: 'Basic', has: () => ['הצעות מחיר ללא הגבלה', 'סבבי תיקונים ומסירה ללקוח', 'כיווץ וידאו'] },
  { key: 'pro', name: 'Pro', has: () => ['סנכרון אוטומטי', 'תמלול ללא הגבלה', `${TIER_DEVICE_SEATS.pro} מחשבים`] },
  {
    key: 'ultra',
    name: 'Ultra',
    has: (c) => [
      <>{c.storageGb == null ? 'אחסון ללא הגבלה' : <><bdi dir="ltr">{c.storageGb}GB</bdi> אחסון</>}</>,
      c.maxRevisionProjects == null ? 'פרויקטים ללא הגבלה' : `${c.maxRevisionProjects} פרויקטים במקביל`,
      `${TIER_DEVICE_SEATS.ultra} מחשבים`,
    ],
  },
]
const month = (c: TierConfig) => {
  const v = Math.round((tierPrice(c, 'yearly').effective / 12) * 100) / 100
  return v > 0 ? `₪${Number.isInteger(v) ? v : v.toFixed(2)}` : null
}

export function End() {
  const { requestDownload } = useDownload()
  const tiers = useLiveTiers()
  const ref = useRef<HTMLElement>(null)
  /** The pen under the word waits until it is seen. */
  const [seen, setSeen] = useState(quiet)
  useEffect(() => {
    const see = new IntersectionObserver(([e]) => e.isIntersecting && (setSeen(true), see.disconnect()), { rootMargin: '0px 0px -45% 0px' })
    see.observe(ref.current!)
    return () => see.disconnect()
  }, [])
  return (
    <section ref={ref} className={seen ? 'slices on' : 'slices'}>
      <div className="slice first">
        <div>
          <h2>
            מתחילים
            <br />
            <span className="one">
              בחינם
              <Underline />
            </span>
          </h2>
          <p>
            בלי הגבלת זמן. לצד <bdi dir="ltr">DaVinci Resolve</bdi> ו־<bdi dir="ltr">Premiere Pro</bdi>, על <bdi dir="ltr">Mac</bdi> ועל{' '}
            <bdi dir="ltr">Windows</bdi>.
          </p>
          <button type="button" className="btn btn-lg" onClick={() => requestDownload()}>
            הורדה חינם
          </button>
        </div>
      </div>
      {PAID.map((p) => {
        const c = tiers?.[p.key]
        const cost = c && month(c)
        return (
          <Link key={p.key} to={`/buy?choose=${p.key}`} className={`slice ${p.key}`}>
            <div>
              <h3>
                <bdi dir="ltr">{p.name}</bdi>
              </h3>
              <strong>{cost || '\u00a0'}</strong>
              <small>{cost ? 'לחודש, בתשלום שנתי' : '\u00a0'}</small>
              <ul>
                {c &&
                  p.has(c).map((h, i) => (
                    <li key={i}>
                      <Check size={13} />
                      <span>{h}</span>
                    </li>
                  ))}
              </ul>
            </div>
          </Link>
        )
      })}
    </section>
  )
}
