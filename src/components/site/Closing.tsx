import { useRef, type ReactNode } from 'react'
import { useDownload } from './DownloadGate'
import { Live } from '../live/Live'
import type { ToolKey } from './tools'

/** The end of a page: slow lines of the tool's background, one line and one button. */
export function Closing({ tool, title, fine = 'שבעה ימי ניסיון, בלי כרטיס אשראי' }: { tool: ToolKey; title: string; fine?: ReactNode }) {
  const { requestDownload } = useDownload()
  const said = useRef<HTMLDivElement>(null)
  return (
    <div className="closing">
      <Live tool={tool} clear={said} calm />
      <div ref={said}>
        <h2>{title}</h2>
        <div data-clear="">
          <button type="button" className="btn btn-p btn-lg" onClick={() => requestDownload()}>
            הורדה חינם
          </button>
          <p className="fine">{fine}</p>
        </div>
      </div>
    </div>
  )
}
