import { useEffect, useState } from 'react'
import { Check } from '../site/icons'
import { photoUrl } from '../live/photos'

/** The app's window for a link that was pasted (its FileDownloadsPage), as code: what to take
 *  and in what quality can be chosen here too, and the download fills the strip of the film. */
const SIZES = ['2K', '1080p', '720p', '480p', '360p']
const BEST = 'הכי גבוהה'

export function Picker() {
  const [film, setFilm] = useState(true)
  const [size, setSize] = useState(BEST)
  const [any, setAny] = useState(true)
  const [state, setState] = useState<'open' | 'going' | 'done'>('open')
  useEffect(() => {
    if (state === 'open') return
    const id = window.setTimeout(() => setState(state === 'going' ? 'done' : 'open'), state === 'going' ? 2400 : 2600)
    return () => window.clearTimeout(id)
  }, [state])
  const pick = (name: string, on: string, label = name) => (
    <button key={name} type="button" className={name === BEST ? 'best' : undefined} aria-pressed={size === name} onClick={() => setSize(name)}>
      {name === BEST ? (
        <>
          {label}, <bdi dir="ltr">4K</bdi>
        </>
      ) : (
        <bdi dir="ltr">{on}</bdi>
      )}
    </button>
  )
  return (
    <div className="picker" data-state={state} role="group" aria-label="כך נראית הורדה מקישור בתוכנה">
      <div className="shot">
        <img src={photoUrl('forestroad')} alt="דרך בין עצים, צילום מרחפן" width={720} height={405} loading="lazy" />
        <div className="strip">
          <i />
        </div>
        <div className="under">
          <span aria-live="polite">
            {state === 'open' ? (
              <>
                כל הסרטון, <bdi dir="ltr">12:40</bdi>
              </>
            ) : state === 'going' ? (
              'מוריד…'
            ) : (
              <>
                <Check size={13} /> ירד, בתיקיית הורדות
              </>
            )}
          </span>
          <span className="cu">להוריד רק קטע…</span>
        </div>
      </div>
      <div className="asks">
        <b>דרך ביער, צילום רחפן</b>
        <span className="by" dir="ltr">
          Galil Aerials
        </span>
        <h3>מה להוריד</h3>
        <div className="two">
          <button type="button" aria-pressed={film} onClick={() => setFilm(true)}>
            וידאו
          </button>
          <button type="button" aria-pressed={!film} onClick={() => setFilm(false)}>
            רק סאונד
          </button>
        </div>
        <div className="how">
          {film ? (
            <>
              <h3>איכות</h3>
              <div className="sizes">
                {pick(BEST, BEST)}
                {SIZES.map((s) => pick(s, s))}
              </div>
              <label>
                <input type="checkbox" checked={any} onChange={() => setAny((v) => !v)} />
                <span>
                  שיתנגן בכל מחשב
                  <small>הקובץ מומר לפורמט שכל נגן וכל תוכנת עריכה פותחים.</small>
                </span>
              </label>
            </>
          ) : (
            <p>
              קובץ <bdi dir="ltr">MP3</bdi> באיכות הגבוהה ביותר שיש במקור
            </p>
          )}
        </div>
        <h3>לאן לשמור</h3>
        <p className="to">
          הורדות <span className="cu">תיקייה אחרת…</span>
        </p>
        <div className="go">
          <button type="button" onClick={() => setState('going')} disabled={state !== 'open'}>
            הורדה
          </button>
          <span>ביטול</span>
        </div>
      </div>
    </div>
  )
}
