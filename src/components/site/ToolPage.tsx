import { useRef, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { FlPage } from './FlPage'
import { Closing } from './Closing'
import { useDownload } from './DownloadGate'
import { Live } from '../live/Live'
import type { ToolKey } from './tools'
import '../../styles/pages/tool.css'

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

/**
 * The page of one tool: its living background with its name over it, its real screen, how
 * the work goes (each step beside the screen it happens in), and what is good to know.
 * Styles: src/styles/pages/tool.css.
 */
export function ToolPage({
  name,
  tool,
  title,
  say,
  plan,
  screen,
  how,
  steps,
  children,
  close,
}: {
  name: string
  tool: ToolKey
  title: string
  say: ReactNode
  /** Which plan it is in. */
  plan: ReactNode
  screen: Shot
  how: string
  steps: { title: string; text: ReactNode; shot: Shot }[]
  children: ReactNode
  close: string
}) {
  const { requestDownload } = useDownload()
  const said = useRef<HTMLDivElement>(null)
  return (
    <FlPage name={`${name} tool-page`} title={title}>
      <div className="open">
        <Live tool={tool} clear={said} />
        <div className="said" ref={said}>
          <h1>{title}</h1>
          <p className="say">{say}</p>
          <div className="actions">
            <button type="button" className="btn btn-p btn-lg" onClick={() => requestDownload()}>
              הורדה חינם
            </button>
            <Link className="btn btn-s btn-lg" to="/buy">
              המחירים
            </Link>
          </div>
          <p className="fine">{plan}</p>
        </div>
      </div>
      <div className="wrap">
        <div className="window">
          <Part {...screen} />
        </div>
        <section id="how">
          <h2>{how}</h2>
          <ol className="how">
            {steps.map((s) => (
              <li key={s.title}>
                <div>
                  <h3>{s.title}</h3>
                  <p>{s.text}</p>
                </div>
                <Part {...s.shot} />
              </li>
            ))}
          </ol>
        </section>
        {children}
      </div>
      <Closing tool={tool} title={close} />
    </FlPage>
  )
}
