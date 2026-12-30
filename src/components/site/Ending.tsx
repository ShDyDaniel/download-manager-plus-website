import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Marks } from '../live/Marks'
import { useDownload } from './DownloadGate'
import { useLiveTiers } from '../../lib/liveTiers'
import { TIER_LABEL, tierPrice, type Tier } from '../../lib/tiers'

/** The end of a tool's page: what plan it is in and what that costs, and the way in. */
export function Ending({ tier, children }: { tier: Tier; children?: ReactNode }) {
  const { requestDownload } = useDownload()
  const tiers = useLiveTiers()
  const v = tiers ? Math.round((tierPrice(tiers[tier], 'yearly').effective / 12) * 100) / 100 : 0
  return (
    <div className="behind">
    <Marks />
    <div className="wrap ending">
      <p>
        {children} ב־<bdi dir="ltr">{TIER_LABEL[tier]}</bdi>
        {v > 0 && (
          <>
            , <b>₪{Number.isInteger(v) ? v : v.toFixed(2)}</b> לחודש בתשלום שנתי
          </>
        )}
        . אפשר לנסות שבוע בחינם, בלי כרטיס אשראי.{' '}
        <Link className="link" to="/buy">
          כל המסלולים
        </Link>
      </p>
      <button type="button" className="btn btn-p btn-lg" onClick={() => requestDownload()}>
        הורדה חינם
      </button>
    </div>
    </div>
  )
}
