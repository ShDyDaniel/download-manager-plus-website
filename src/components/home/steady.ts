/**
 * The height of the window, the same all the time a page is read. A phone's browser folds its
 * bars while the page is scrolled and gives the page more room, each browser in its own way; what
 * is measured by the window would move under the finger. On a phone the height with the bars open
 * is taken once, and again only when the phone is turned. Below it every scene goes on for a
 * while (--skirt in the styles), for the room that opens there.
 */
const touch = typeof window !== 'undefined' && window.matchMedia('(pointer:coarse)').matches
let kept = 0
let wide = 0

export const isTouch = () => touch

export function steadyHeight() {
  if (!touch) return window.innerHeight
  if (wide !== window.innerWidth) {
    wide = window.innerWidth
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:100svh;visibility:hidden;pointer-events:none'
    document.body.append(probe)
    kept = Math.min(probe.offsetHeight || window.innerHeight, window.innerHeight)
    probe.remove()
  }
  return kept
}

/** How far a scene goes on under the window: --skirt, in px. */
export const skirt = () => (window.matchMedia('(max-width:1000px)').matches ? 8 * parseFloat(getComputedStyle(document.documentElement).fontSize) : 0)
