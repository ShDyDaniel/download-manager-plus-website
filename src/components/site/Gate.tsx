import { useRef, type ReactNode } from 'react'
import { Live } from '../live/Live'
import type { ToolKey } from './tools'

/** A page that is one box (sign in, a link that was opened, an answer): the box stands in
 *  the middle, over slow lines of a tool's background. */
export function Gate({ tool = 'downloads', wide, children }: { tool?: ToolKey; wide?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  return (
    <div className="gate">
      <Live tool={tool} clear={box} calm />
      <div ref={box} className={wide ? 'wide' : undefined}>
        <div data-clear="">{children}</div>
      </div>
    </div>
  )
}
