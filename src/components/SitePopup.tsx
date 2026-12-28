import { useEffect, useState } from 'react'
import { X } from 'lucide-react'

/** Admin-configured announcement popup for the website. Frequency is
 *  enforced locally (no cookies, no server tracking) keyed by the
 *  popup's id, so changing the popup re-shows it. */
interface Popup {
  enabled: boolean
  id: string
  title: string
  body: string
  /** Rich content rendered from the admin block builder (styled text,
   *  headings, buttons, links, images). Preferred over title/body. */
  bodyHtml?: string
  imageUrl: string
  frequency: 'always' | 'daily' | 'once'
  target: 'web' | 'desktop' | 'both'
  size?: 'small' | 'medium' | 'large'
  linkUrl?: string
}

/** The typefaces that can be chosen in the panel. Asked for only by a message that uses one of
 *  them: a visit to the site sends nothing to Google. */
let popupFontsInjected = false
function ensurePopupFonts(html = '') {
  if (popupFontsInjected || !/Rubik|Assistant|Heebo|Varela|Secular|Frank Ruhl|Suez|Bellefair|Miriam|Alef/.test(html)) return
  popupFontsInjected = true
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href =
    'https://fonts.googleapis.com/css2?family=Rubik:wght@400;500;700&family=Assistant:wght@400;600;700&family=Heebo:wght@400;700&family=Varela+Round&family=Secular+One&family=Frank+Ruhl+Libre:wght@400;500;700&family=Suez+One&family=Bellefair&family=Miriam+Libre:wght@400;700&family=Alef:wght@400;700&display=swap'
  document.head.appendChild(link)
}

const SIZE_MAX_W: Record<'small' | 'medium' | 'large', string> = {
  small: 'max-w-sm',
  medium: 'max-w-lg',
  large: 'max-w-3xl',
}

function shouldShow(p: Popup): boolean {
  if (!p.enabled || !p.id) return false
  if (p.target !== 'web' && p.target !== 'both') return false
  if (!p.title && !p.body && !p.bodyHtml && !p.imageUrl) return false
  try {
    if (p.frequency === 'always') return true
    const key = `dmplus.popup.${p.id}`
    if (p.frequency === 'once') return !localStorage.getItem(key)
    if (p.frequency === 'daily') {
      const today = new Date().toISOString().slice(0, 10)
      return localStorage.getItem(key) !== today
    }
  } catch {
    return true
  }
  return true
}
function markShown(p: Popup): void {
  try {
    const key = `dmplus.popup.${p.id}`
    if (p.frequency === 'once') localStorage.setItem(key, '1')
    else if (p.frequency === 'daily')
      localStorage.setItem(key, new Date().toISOString().slice(0, 10))
  } catch {
    /* ignore */
  }
}

export function SitePopup() {
  const [popup, setPopup] = useState<Popup | null>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const r = await fetch('/api/paypal?action=get-popup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        const j = (await r.json()) as { popup?: Popup }
        const p = j.popup
        if (!alive || !p) return
        if (shouldShow(p)) {
          ensurePopupFonts(p.bodyHtml)
          setPopup(p)
          setOpen(true)
          markShown(p)
        }
      } catch {
        /* ignore */
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  if (!open || !popup) return null
  const { title, body, bodyHtml, imageUrl, linkUrl } = popup
  const maxW = SIZE_MAX_W[popup.size || 'medium']
  const isExternal = /^https?:\/\//i.test(linkUrl || '')
  const img = imageUrl ? (
    <img
      src={imageUrl}
      alt=""
      className="max-h-[60vh] w-full bg-black/20 object-contain"
    />
  ) : null
  return (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/60 p-4"
      onClick={() => setOpen(false)}
    >
      <div
        dir="rtl"
        role="dialog"
        aria-modal
        className={`relative max-h-[calc(100dvh-2rem)] w-full ${maxW} overflow-y-auto rounded-lg bg-[#29292c] shadow-2xl`}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="סגירה"
          className="absolute left-3 top-3 z-10 flex h-9 w-9 items-center justify-center rounded-md bg-black/60 text-white transition-colors hover:bg-black/80"
        >
          <X className="h-4 w-4" />
        </button>
        {img && linkUrl ? (
          <a
            href={linkUrl}
            {...(isExternal
              ? { target: '_blank', rel: 'noopener noreferrer' }
              : {})}
            onClick={() => setOpen(false)}
            className="block cursor-pointer"
          >
            {img}
          </a>
        ) : (
          img
        )}
        {bodyHtml ? (
          <div
            dir="rtl"
            className="p-5"
            dangerouslySetInnerHTML={{ __html: bodyHtml }}
          />
        ) : (
          (title || body) && (
            <div className="p-6">
              {title && <div className="text-xl font-bold text-fg">{title}</div>}
              {body && (
                <div className="mt-2 whitespace-pre-line text-base leading-relaxed text-fg-secondary">
                  {body}
                </div>
              )}
            </div>
          )
        )}
      </div>
    </div>
  )
}
