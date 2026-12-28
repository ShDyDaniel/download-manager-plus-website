import type { CSSProperties } from 'react'

type Place = [x: number, y: number, w: number, h: number]

/** A part of a real screen of the app (1200 by 800). */
export interface Shot {
  src: string
  alt: string
  part?: Place
  /** What of it is shown on a phone, where the whole of it would be too small to read. */
  phone?: Place
}

const at = ([x, y, w, h]: Place, name = '') =>
  ({
    [`--${name}shape`]: `${w} / ${h}`,
    [`--${name}wide`]: `${(1200 / w) * 100}%`,
    [`--${name}left`]: `${(-x / w) * 100}%`,
    [`--${name}top`]: `${(-y / h) * 100}%`,
  }) as CSSProperties

export function Part({ src, alt, part = [0, 0, 1200, 800], phone }: Shot) {
  return (
    <div className={phone ? 'part near' : 'part'} style={{ ...at(part), ...(phone && at(phone, 'n')) }}>
      <img src={src} alt={alt} loading="lazy" />
    </div>
  )
}
