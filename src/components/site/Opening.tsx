import type { ReactNode } from 'react'
import { useDownload } from './DownloadGate'
import { Live } from '../live/Live'
import type { ToolKey } from './tools'

/** The opening of a page: the tool at its work fills the screen, and the title stands in the
 *  lower third of it, as titles do. */
export function Opening({ tool, title, say, note, plain }: {
  tool: ToolKey
  title: ReactNode
  say?: ReactNode
  /** Under the button. */
  note?: ReactNode
  /** Without the button. */
  plain?: boolean
}) {
  const { requestDownload } = useDownload()
  return (
    <div className="opening">
      <Live tool={tool} />
      <div className="title">
        <div>
          <h1>{title}</h1>
          {say && <p className="say">{say}</p>}
        </div>
        {!plain && (
          <div>
            <button type="button" className="btn btn-p btn-lg" onClick={() => requestDownload()}>
              הורדה חינם
            </button>
            {note && <p>{note}</p>}
          </div>
        )}
      </div>
    </div>
  )
}
