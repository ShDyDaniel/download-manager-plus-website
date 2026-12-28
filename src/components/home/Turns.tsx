import { createContext, useEffect, type ReactNode, type RefObject } from 'react'
import { quiet } from '../live/quiet'
import { isTouch, skirt, steadyHeight } from './steady'
import type { ToolKey } from '../site/tools'

/**
 * How one scene of the home page goes into the next: a wipe, as between two clips. A scene that
 * has arrived stays where it is, and the next one comes over it with a slanted edge and a line
 * on it, the same slant and line that part the words from the picture inside a scene. The edge
 * levels out as the scene lands. All of it follows the scroll. A tool that is chosen by its tab
 * or in the menu comes in one such wipe over what is seen now, however far away it is.
 * Styles: .turn in src/styles/pages/home.css.
 */
export const InTurn = createContext(false)

export function Turn({ tool, end, children }: { tool?: ToolKey; /** the last one, after the tools */ end?: boolean; children: ReactNode }) {
  return (
    <InTurn.Provider value>
      <div className={end ? 'turn last' : 'turn'} id={tool && `tool-${tool}`} data-turn={tool ?? (end ? 'end' : '')}>
        {children}
      </div>
    </InTurn.Provider>
  )
}

const fit = (v: number) => Math.max(0, Math.min(1, v))
/** How long the wipe to a chosen tool takes, in ms. */
const LONG = 950

/** Goes to a scene in one wipe. False: there is no such scene on the page. */
export const goToScene = (id: string) => !window.dispatchEvent(new CustomEvent('fl:scene', { detail: id, cancelable: true }))

export function useTurns(show: RefObject<HTMLElement | null>, onTool: (tool: ToolKey | null) => void) {
  useEffect(() => {
    const el = show.current!
    const turns = [...el.querySelectorAll<HTMLElement>(':scope>.turn')]
    const scenes = turns.map((t) => t.firstElementChild as HTMLElement)
    const still = quiet()
    const steep = () => Math.min(el.clientWidth * (el.clientWidth < 1000 ? 0.16 : 0.11), 210)
    el.classList.toggle('still', still)
    const wrote = new Map<string, string>()
    const write = (i: number, name: string, v: string) => {
      if (wrote.get(i + name) === v) return
      wrote.set(i + name, v)
      scenes[i].style.setProperty(name, v)
    }
    let frame = 0
    let tool: string | undefined
    /** The two scenes of a wipe that runs now; the scroll leaves them alone. */
    let held: number[] = []
    let finish: (() => void) | null = null
    let told = 0
    const move = () => {
      frame = 0
      const high = steadyHeight()
      const under = skirt()
      if (told !== high) {
        told = high
        if (isTouch()) el.style.setProperty('--small', `${high}px`)
        // (Not a media query: that one would change when the browser folds its bars.)
        el.toggleAttribute('data-low', high <= 620)
      }
      const head = 4 * parseFloat(getComputedStyle(document.documentElement).fontSize)
      const slope = steep()
      const bar = el.querySelector<HTMLElement>(':scope>.bar')?.offsetHeight ?? 0
      const tops = turns.map((t) => t.getBoundingClientRect().top)
      const now = turns[Math.max(0, tops.filter((t) => t <= high * 0.5).length - 1)].dataset.turn
      // The end keeps the last tab.
      if (now !== tool) onTool(((tool = now) === 'end' ? 'timetrack' : (now as ToolKey)) || null)
      el.toggleAttribute('data-end', now === 'end' && tops[tops.length - 1] <= head + 1 && !held.length)
      if (still) return
      turns.forEach((t, i) => {
        if (held.includes(i)) return
        // A scene taller than the window stays by its bottom, when all of it was seen: its end
        // stands on the bar of tabs. (The timeline's scene has a stay of its own inside.)
        const tall = scenes[i].offsetHeight - under
        const over = scenes[i].dataset.tool === 'sync' ? 0 : bar
        write(i, '--stay', `${Math.round(tall > high - head + 2 ? high - over - tall : head)}px`)
        if (i) {
          const away = tops[i] - head
          const k = fit(away / (high * 0.62))
          write(i, '--s', `${(slope * (k * k * (3 - 2 * k))).toFixed(1)}px`)
          write(i, '--e', fit(k * 9).toFixed(2))
        }
        const next = i + 1 < turns.length ? tops[i + 1] - head : Infinity
        write(i, '--p', next === Infinity ? '0' : fit(1 - next / (high - head)).toFixed(3))
        t.toggleAttribute('data-covered', next <= 0.5)
      })
    }
    const on = () => (frame ||= requestAnimationFrame(move))
    const go = (e: Event) => {
      const to = turns.findIndex((t) => t.id === (e as CustomEvent<string>).detail)
      if (to < 0) return
      e.preventDefault()
      finish?.()
      const head = 4 * parseFloat(getComputedStyle(document.documentElement).fontSize)
      const land = () => window.scrollTo({ top: turns[to].getBoundingClientRect().top + window.scrollY - head, behavior: 'instant' })
      const from = turns.findIndex((t) => t.dataset.turn === tool)
      if (still || from < 0 || from === to) return land(), move()
      // What is seen now is held where it is, the page goes to the chosen scene at once, and
      // one of the two moves: the chosen one up over the other, or, on the way back, the other
      // one down and off it.
      const high = window.innerHeight
      const old = scenes[from]
      const place = old.getBoundingClientRect()
      const inner = old.querySelector<HTMLElement>(':scope>.hold')
      const deep = inner ? inner.getBoundingClientRect().top - place.top : 0
      const down = to > from
      const [mover, under] = down ? [to, from] : [from, to]
      turns[from].style.height = `${turns[from].offsetHeight}px`
      turns[mover].style.zIndex = '3'
      turns[under].style.zIndex = '2'
      Object.assign(old.style, { position: 'fixed', top: `${place.top}px`, left: '0', width: `${el.clientWidth}px`, height: `${place.height}px` })
      if (inner) Object.assign(inner.style, { position: 'relative', top: `${deep}px` })
      held = [from, to]
      turns[to].toggleAttribute('data-covered', false)
      turns[to].dataset.arrives = ''
      write(to, '--stay', `${head}px`)
      const slope = steep()
      const show = (k: number) => {
        // k: how far the upper one has come over the other.
        const away = fit((1 - k) / 0.62)
        write(mover, '--s', `${(slope * (away * away * (3 - 2 * away))).toFixed(1)}px`)
        write(mover, '--e', fit(away * 9).toFixed(2))
        write(mover, '--p', '0')
        scenes[mover].style.transform = `translateY(${((1 - k) * (high - head)).toFixed(1)}px)`
        write(under, '--p', k.toFixed(3))
        write(under, '--s', '0.0px')
        write(under, '--e', '0.00')
      }
      show(down ? 0 : 1)
      land()
      const start = performance.now()
      let run = 0
      finish = () => {
        cancelAnimationFrame(run)
        finish = null
        turns[from].style.height = ''
        turns[from].style.zIndex = turns[to].style.zIndex = ''
        delete turns[to].dataset.arrives
        Object.assign(old.style, { position: '', top: '', left: '', width: '', height: '' })
        if (inner) Object.assign(inner.style, { position: '', top: '' })
        scenes[mover].style.transform = ''
        held = []
        move()
      }
      const step = (now: number) => {
        const t = fit((now - start) / LONG)
        const k = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
        show(down ? k : 1 - k)
        if (t < 1) run = requestAnimationFrame(step)
        else finish?.()
      }
      run = requestAnimationFrame(step)
    }
    const size = new ResizeObserver(on)
    scenes.forEach((s) => size.observe(s))
    // Someone goes back with the keyboard to what is covered now: it comes back.
    const back = (e: FocusEvent) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('.turn')
      if (t?.hasAttribute('data-covered')) t.scrollIntoView({ block: 'start' })
    }
    move()
    window.addEventListener('scroll', on, { passive: true })
    window.addEventListener('resize', on)
    el.addEventListener('focusin', back)
    window.addEventListener('fl:scene', go)
    return () => {
      finish?.()
      window.removeEventListener('fl:scene', go)
      cancelAnimationFrame(frame)
      size.disconnect()
      window.removeEventListener('scroll', on)
      window.removeEventListener('resize', on)
      el.removeEventListener('focusin', back)
    }
  }, [show, onTool])
}
