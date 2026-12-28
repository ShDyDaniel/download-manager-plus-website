import { useEffect, useRef, useState, type ReactNode } from 'react'
import { random } from '../live/fileArt'
import { photoUrl } from '../live/photos'
import { Check } from '../site/icons'

/** The scene of a link on a phone. What comes down is the picture itself, from side to side, and
 *  the line that parts it from the words is the progress of the download. Only the sound: the
 *  film gives its place to its wave. */
const TAKE = ['4K', '1080p', 'סאונד'] as const

/** The sound of the film, over the whole width. */
function Wave() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const el = ref.current!, c = el.getContext('2d')!
    const size = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight, d = devicePixelRatio
      if (!w || !h) return
      ;(el.width = Math.round(w * d)), (el.height = Math.round(h * d))
      c.scale(d, d)
      const rnd = random(90217), mid = (h - 40) / 2 + 4
      let loud = 0.4, to = 0.4
      for (let x = 2; x < w; x += 5) {
        if (rnd() < 0.16) to = rnd() < 0.2 ? 0.08 : 0.25 + rnd() * 0.75
        loud += (to - loud) * 0.4
        const tall = Math.max(2, loud * (0.45 + rnd() * 0.55) * (h - 76) * 0.5)
        c.fillStyle = '#e8a15d'
        c.beginPath()
        c.roundRect(x, mid - tall, 3, tall * 2, 1.5)
        c.fill()
      }
    })
    size.observe(el)
    return () => size.disconnect()
  }, [])
  return <canvas ref={ref} aria-hidden />
}

export function PhoneLink({ words }: { words: ReactNode }) {
  const [take, setTake] = useState<(typeof TAKE)[number]>('4K')
  const [state, setState] = useState<'open' | 'going' | 'done'>('open')
  useEffect(() => {
    if (state === 'open') return
    const id = window.setTimeout(() => setState(state === 'going' ? 'done' : 'open'), state === 'going' ? 2400 : 2600)
    return () => window.clearTimeout(id)
  }, [state])
  return (
    <>
      <div className="clip" data-state={state} data-sound={take === 'סאונד' || undefined}>
        <img src={photoUrl('forestroad')} alt="דרך בין עצים, צילום מרחפן" width={720} height={404} />
        <Wave />
        <i>
          <b />
        </i>
      </div>
      {words}
      <div className="take">
        <div role="group" aria-label="מה להוריד">
          {TAKE.map((t) => (
            <button key={t} type="button" aria-pressed={take === t} onClick={() => setTake(t)}>
              <bdi>{t}</bdi>
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-p" onClick={() => setState('going')} disabled={state !== 'open'}>
          <span aria-live="polite">
            {state === 'open' ? (
              'הורדה'
            ) : state === 'going' ? (
              'מוריד…'
            ) : (
              <>
                <Check size={16} /> ירד
              </>
            )}
          </span>
        </button>
      </div>
    </>
  )
}
