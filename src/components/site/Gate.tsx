import { useRef, type ReactNode } from 'react'
import { Live } from '../live/Live'
import { Marks } from '../live/Marks'
import type { ToolKey } from './tools'

/** A page that is one box (sign in, a link that was opened, an answer): the box stands in
 *  the middle, over slow lines of a tool's background, or over the mark itself. */
export function Gate({ tool = 'downloads', wide, marks, children }: { tool?: ToolKey; wide?: boolean; marks?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  return (
    <div className="gate">
      {marks ? <Marks /> : <Live tool={tool} clear={box} calm />}
      <div ref={box} className={wide ? 'wide' : undefined}>
        <div data-clear="">{children}</div>
      </div>
    </div>
  )
}
