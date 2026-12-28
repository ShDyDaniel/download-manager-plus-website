/** A part of a real screen of the app (1200 by 800). */
export interface Shot {
  src: string
  alt: string
  part?: [x: number, y: number, w: number, h: number]
}

export function Part({ src, alt, part: [x, y, w, h] = [0, 0, 1200, 800] }: Shot) {
  return (
    <div className="part" style={{ aspectRatio: `${w} / ${h}` }}>
      <img
        src={src}
        alt={alt}
        loading="lazy"
        style={{ width: `${(1200 / w) * 100}%`, left: `${(-x / w) * 100}%`, top: `${(-y / h) * 100}%` }}
      />
    </div>
  )
}
