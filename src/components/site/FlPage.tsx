import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import { Gate } from './Gate'
import { SiteFooter, SiteHeader } from './SiteChrome'
import type { ToolKey } from './tools'

/**
 * Frame of every redesigned page: the `.fl` root (tokens + components from
 * src/styles/fl.css), header, main, footer.
 *
 *   chrome="full" — header with the menus + footer (marketing pages)
 *   chrome="min"  — logo bar only (pages opened from a link or from the app:
 *                   install, trial, auth-action, support pages, partner…)
 *
 * `name` gives the page its own scope class (.pg-<name>) for its CSS in
 * src/styles/pages/<name>.css.
 */
export function FlPage({
  name,
  chrome = 'full',
  title,
  hideDownload = false,
  live,
  children,
}: {
  name: string
  chrome?: 'full' | 'min'
  /** Document title (without the site name). */
  title?: string
  /** No "הורדה חינם" button in the header (the signed-in workspaces). */
  hideDownload?: boolean
  /** The page is one box: it stands in the middle, over slow lines of this tool. */
  live?: ToolKey
  children: React.ReactNode
}) {
  const location = useLocation()
  useEffect(() => {
    if (title) document.title = `${title} · פריימליין`
    return () => {
      document.title = 'פריימליין · תוכנה ליוצרי תוכן ועורכי וידאו'
    }
  }, [title])
  // Links like /#features land on the section, below the sticky header.
  useEffect(() => {
    if (!location.hash) return
    const id = decodeURIComponent(location.hash.slice(1))
    // The home page brings its scenes itself (components/home/Turns.tsx).
    const go = () => window.dispatchEvent(new CustomEvent('fl:scene', { detail: id, cancelable: true })) && document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' })
    const t = window.setTimeout(go, 60)
    return () => window.clearTimeout(t)
  }, [location.hash, location.pathname, location.key])

  return (
    <div className="fl" data-chrome={chrome}>
      <a className="skip" href="#main">
        דילוג לתוכן
      </a>
      <SiteHeader chrome={chrome} hideDownload={hideDownload} />
      <main id="main">
        <div className={`page pg-${name}`}>{live ? <Gate tool={live} wide>{children}</Gate> : children}</div>
      </main>
      {chrome === 'full' && <SiteFooter />}
    </div>
  )
}
