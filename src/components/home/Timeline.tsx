import { useEffect, useRef, type MutableRefObject } from 'react'
import { random } from '../live/fileArt'
import { Film, Mic } from '../site/icons'

/**
 * The timeline of the sync scene, drawn: three cameras and a recorder that heard the same
 * day. Every file first lies against the one before it, as an editor drops them; the playhead
 * pushes each one to the moment it was filmed at and goes on over it. The sound of every file
 * is cut from one sound, so that where a file is in its place its peaks stand under the peaks
 * of the others. Places are in units of a timeline 2000 wide (from the app's own screen).
 */
const WIDE = 2000, NAMES = 249, ROW = 157, GAP = 2
/** So much less is left for the names in a narrow window, and everything stands that much to the left. */
const NARROW = 99
interface File {
  name: string
  /** Where it was filmed, and how long it is. */
  at: number
  long: number
  /** Nothing else heard it. */
  lost?: boolean
  /** The rest of the file before it: the recorder's clock had drifted there. */
  rest?: boolean
  note?: string
}
const ROWS: { name: string; count: string; icon: typeof Film; loud: number; flat: number; hiss: number; files: File[] }[] = [
  { name: 'מצלמה 1', count: '6 קבצים', icon: Film, loud: 0.95, flat: 1, hiss: 0.05, files: [
    { name: 'C0041.MP4', at: 263, long: 272 }, { name: 'C0042.MP4', at: 552, long: 148 }, { name: 'C0043.MP4', at: 723, long: 310 }, { name: 'C0044.MP4', at: 1052, long: 83 }, { name: 'C0045.MP4', at: 1170, long: 253 }, { name: 'C0046.MP4', at: 1447, long: 351 }] },
  { name: 'מצלמה 2', count: '6 קבצים', icon: Film, loud: 0.78, flat: 0.9, hiss: 0.07, files: [
    { name: 'MVI_6415.MOV', at: 255, long: 203 }, { name: 'MVI_6416.MOV', at: 478, long: 235 }, { name: 'MVI_6417.MOV', at: 775, long: 178 }, { name: 'MVI_6418.MOV', at: 978, long: 275 }, { name: 'MVI_6419.MOV', at: 1293, long: 112 }, { name: 'MVI_6420.MOV', at: 1430, long: 311 }] },
  { name: 'מצלמה 3', count: '5 קבצים', icon: Film, loud: 1, flat: 0.68, hiss: 0.1, files: [
    { name: 'GX010231.MP4', at: 422, long: 110 }, { name: 'GX010232.MP4', at: 577, long: 110 }, { name: 'GX010233.MP4', at: 880, long: 110 }, { name: 'GX010234.MP4', at: 1217, long: 110 }, { name: 'GX010235.MP4', at: 1815, long: 67, lost: true }] },
  { name: 'הקלטה 1', count: 'קובץ אחד', icon: Mic, loud: 1, flat: 1.15, hiss: 0.02, files: [
    { name: 'ZOOM0004.WAV', at: 250, long: 700, note: 'ייחוס' }, { name: '', at: 968, long: 827, rest: true }] },
]
const INK = {
  wait: { body: '#38383d', head: '#4c4c52', wave: '#85858d', core: '#a5a5ad', say: '#d4d4d9' },
  sync: { body: '#25506f', head: '#376b94', wave: '#6fabd8', core: '#a9d6f6', say: '#eaf4fc' },
  lost: { body: '#653434', head: '#93494a', wave: '#d28780', core: '#f0b5ae', say: '#fdeceb' },
}

/** What everybody there heard: talk and rests, words in the talk and syllables in the words. */
const FINE = 4
const HEARD = (() => {
  const rnd = random(4127), n = WIDE * FINE, v = new Float32Array(n)
  const uneven = (every: number) => {
    const p = Array.from({ length: Math.ceil(n / every) + 2 }, rnd)
    return (i: number) => {
      const x = i / every, a = Math.floor(x), t = x - a, k = t * t * (3 - 2 * t)
      return p[a] * (1 - k) + p[a + 1] * k
    }
  }
  for (let x = 0; x < n; ) {
    const long = (9 + rnd() * 58) * FINE, loud = 0.35 + rnd() * 0.65
    for (let i = 0; i < long && x + i < n; i++) v[Math.floor(x + i)] = loud * Math.min(1, (i / long) * 11, (1 - i / long) * 6) ** 0.7
    x += long + (2 + rnd() * rnd() * 34) * FINE
  }
  const slow = uneven(70 * FINE), word = uneven(4.4 * FINE), syllable = uneven(1.3 * FINE)
  let top = 0
  for (let i = 0; i < n; i++) top = Math.max(top, (v[i] *= (0.45 + 0.55 * slow(i)) * (0.22 + 0.78 * word(i) ** 1.3) * (0.4 + 0.75 * syllable(i))))
  return v.map((x) => (x / top) ** 0.74)
})()

interface Drawn { wait: HTMLCanvasElement; done: HTMLCanvasElement }

export function Timeline({ paint }: { /** gets the function that moves the playhead, 0..1 */ paint: MutableRefObject<((at: number) => void) | null> }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const el = ref.current!, box = el.parentElement!, c = el.getContext('2d')!
    let font = ''
    let at = 0, w = 0, h = 0, d = 1, unit = 1, drawn: Drawn[][] = []
    const sprite = (row: (typeof ROWS)[number], f: File, ink: typeof INK.wait, seed: number) => {
      const e = document.createElement('canvas'), g = e.getContext('2d')!, W = (e.width = Math.max(2, Math.round(f.long * unit * d))), H = (e.height = Math.round(142 * unit * d))
      const head = Math.round(H * 0.2), r = 3.5 * d, mid = head + (H - head) / 2, half = ((H - head) / 2) * 0.88, rnd = random(seed * 7919 + 3), split = f.note ? 1 : f.rest ? 2 : 0
      g.beginPath()
      g.roundRect(0, 0, W, H, split === 1 ? [r, 0, 0, r] : split === 2 ? [0, r, r, 0] : r)
      g.clip()
      g.fillStyle = ink.body
      g.fillRect(0, 0, W, H)
      g.fillStyle = ink.head
      g.fillRect(0, 0, W, head)
      const from = f.lost ? 640 : f.at, tall = new Float32Array(W)
      for (let x = 0; x < W; x++) {
        // The loudest moment inside this column, as every editor draws it.
        let top = 0
        for (let i = Math.floor((from + x / (unit * d)) * FINE), to = Math.max(i + 1, (from + (x + 1) / (unit * d)) * FINE); i < to; i++) top = Math.max(top, HEARD[i] ?? 0)
        tall[x] = Math.min(1, top ** row.flat * row.loud * (0.74 + 0.3 * rnd()) + row.hiss * (0.5 + 0.7 * rnd()))
      }
      g.fillStyle = ink.wave
      for (let x = 0; x < W; x++) g.fillRect(x, mid - tall[x] * half, 1, tall[x] * half * 2)
      g.fillStyle = ink.core
      for (let x = 0; x < W; x++) {
        const a = (tall[Math.max(0, x - 2)] + tall[Math.max(0, x - 1)] + tall[x] + tall[Math.min(W - 1, x + 1)] + tall[Math.min(W - 1, x + 2)]) / 5
        g.fillRect(x, mid - a * half * 0.52, 1, a * half * 1.04)
      }
      if (f.name) {
        const size = Math.min(head * 0.62, 14 * d), room = W - size
        g.font = `500 ${size}px ${font}`
        g.textBaseline = 'middle'
        g.fillStyle = ink.say
        let say = f.name
        while (say.length > 2 && g.measureText(say === f.name ? say : say + '…').width > room) say = say.slice(0, -1)
        say = say === f.name ? say : say + '…'
        g.fillText(say, size * 0.6, head / 2 + 0.5 * d)
        if (f.note) {
          const x = size * 1.4 + g.measureText(say).width
          g.globalAlpha = 0.62
          g.font = `400 ${size * 0.92}px ${font}`
          g.fillText(f.note, x, head / 2 + 0.5 * d)
        }
      }
      return e
    }
    const draw = () => {
      if (!w || !drawn.length) return
      const px = unit * d, head = ((NAMES + 1) * unit + (w * 0.99 - (NAMES + 1) * unit) * at) * d
      c.clearRect(0, 0, el.width, el.height)
      ROWS.forEach((row, r) => {
        const top = Math.round((r * ROW + 7) * px)
        if (top > el.height) return
        let end = 0
        row.files.forEach((f, i) => {
          const s = drawn[r][i], lies = i ? end + (f.rest ? 0 : GAP * px) : f.at * px, x = Math.round(i ? Math.min(f.at * px, Math.max(lies, head)) : lies), cut = Math.max(0, Math.min(s.wait.width, Math.round(head - x)))
          if (f.rest && x > end) {
            // Where the clock had drifted: the place is left open, and marked.
            c.save()
            c.beginPath()
            c.rect(end, top, x - end, s.wait.height)
            c.fillStyle = '#1b2a36'
            c.fill()
            c.clip()
            c.strokeStyle = '#0f171e'
            c.lineWidth = 4 * px
            c.beginPath()
            for (let y = -20; y < s.wait.height / px + 20; y += 12) c.moveTo(end - 4 * px, top + (y + 14) * px), c.lineTo(x + 4 * px, top + (y - 12) * px)
            c.stroke()
            c.restore()
          }
          if (cut) c.drawImage(s.done, 0, 0, cut, s.done.height, x, top, cut, s.done.height)
          if (cut < s.wait.width) c.drawImage(s.wait, cut, 0, s.wait.width - cut, s.wait.height, x + cut, top, s.wait.width - cut, s.wait.height)
          end = x + s.wait.width
        })
      })
    }
    const fit = () => {
      if (!box.clientWidth || !box.clientHeight) return
      // (Asked here and not when the page opens: its styles may not have come yet.)
      font = getComputedStyle(el).fontFamily
      const tall = box.clientHeight, small = matchMedia('(max-width:1000px) and (min-height:480.1px)').matches, next = small ? tall / (ROW * 4) : box.clientWidth / WIDE, dense = Math.min(3, devicePixelRatio)
      const same = next === unit && dense === d && drawn.length
      ;(h = tall), (d = dense), (unit = next)
      const left = small ? NARROW * unit : 0
      w = box.clientWidth + left
      el.style.left = `${-left}px`
      el.style.width = `${w}px`
      ;(el.width = Math.round(w * d)), (el.height = Math.round(h * d))
      if (!same) drawn = ROWS.map((row, r) => row.files.map((f, i) => ({ wait: sprite(row, f, INK.wait, r * 20 + i), done: sprite(row, f, f.lost ? INK.lost : INK.sync, r * 20 + i) })))
      draw()
    }
    paint.current = (to) => ((at = to), draw())
    // Drawn when the scene is near, and not while the page opens.
    let size: ResizeObserver | null = null
    const near = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return
      near.disconnect()
      size = new ResizeObserver(fit)
      size.observe(box)
    }, { rootMargin: '100% 0px' })
    near.observe(box)
    return () => {
      paint.current = null
      near.disconnect()
      size?.disconnect()
    }
  }, [paint])
  return (
    <>
      <canvas ref={ref} role="img" aria-label="שלוש מצלמות והקלטה: כל קובץ צמוד לקודם, וקו ההשמעה מעביר כל אחד לרגע שבו הוקלט" />
      <div className="names" aria-hidden>
        {ROWS.map((r) => (
          <div key={r.name}>
            <r.icon size="1.125em" />
            <span>
              {r.name}
              <small>{r.count}</small>
            </span>
          </div>
        ))}
      </div>
    </>
  )
}
