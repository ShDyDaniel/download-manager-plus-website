import { useCallback, useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'

interface SeatDevice {
  deviceId: string
  claimedAt: string | null
  lastSeenAt: string | null
  platform: string | null
  appVersion: string | null
  model: string | null
  blocked: boolean
  active: boolean
}

function ago(s: string | null): string {
  if (!s) return '—'
  const t = new Date(s).getTime()
  if (!Number.isFinite(t)) return '—'
  const m = Math.floor((Date.now() - t) / 60000)
  if (m < 1) return 'עכשיו'
  if (m < 60) return `לפני ${m} דק׳`
  const h = Math.floor(m / 60)
  if (h < 24) return `לפני ${h} שע׳`
  const d = Math.floor(h / 24)
  return d === 1 ? 'אתמול' : `לפני ${d} ימים`
}

async function api<T>(action: string, body: Record<string, unknown>): Promise<T> {
  const r = await fetch(`/api/paypal?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return (await r.json().catch(() => ({}))) as T
}

/**
 * "The computers on my account", in the personal area.
 *
 * Reading is free; RELEASING deliberately isn't. It needs a code sent to the
 * account's email, because being signed in to this page proves only that
 * someone has a session — not that they're the person paying for the plan. A
 * borrowed laptop must not be able to evict the owner's machine.
 */
export function MyComputers({ token }: { token: string }) {
  const [devices, setDevices] = useState<SeatDevice[] | null>(null)
  const [seats, setSeats] = useState<number | null>(null)
  const [exempt, setExempt] = useState(false)
  const [error, setError] = useState('')
  const [target, setTarget] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [released, setReleased] = useState(false)

  const load = useCallback(async () => {
    setError('')
    try {
      const j = await api<{
        ok?: boolean
        error?: string
        exempt?: boolean
        seats?: number | null
        devices?: SeatDevice[]
      }>('device-list', { sessionToken: token })
      if (!j.ok) {
        setError(j.error === 'unauthorized' ? '' : j.error || 'טעינה נכשלה')
        setDevices([])
        return
      }
      setExempt(j.exempt === true)
      setSeats(j.seats ?? null)
      setDevices(j.devices || [])
    } catch {
      setError('טעינה נכשלה')
      setDevices([])
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  async function startRelease(deviceId: string) {
    setBusy(true)
    setError('')
    const j = await api<{ ok?: boolean; error?: string }>(
      'device-release-request-code',
      { sessionToken: token },
    )
    setBusy(false)
    if (!j.ok) {
      setError(j.error || 'שליחת הקוד נכשלה.')
      return
    }
    setTarget(deviceId)
    setCode('')
  }

  async function confirm() {
    setBusy(true)
    setError('')
    const j = await api<{ ok?: boolean; error?: string }>('device-release-confirm', {
      sessionToken: token,
      code: code.trim(),
      deviceId: target,
    })
    setBusy(false)
    if (!j.ok) {
      setError(j.error || 'השחרור נכשל.')
      return
    }
    setTarget('')
    setCode('')
    setReleased(true)
    setTimeout(() => setReleased(false), 3000)
    await load()
  }

  // Nothing to manage (no desktop installs yet, or an exempt admin account).
  if (devices !== null && (exempt || devices.length === 0)) return null

  return (
    <section>
      <h2>המחשבים שלי</h2>
      <div>
        <p>
          {seats != null
            ? `${devices?.length ?? 0} מתוך ${seats} מחשבים בשימוש. מקום מתפנה רק כשמשחררים מחשב.`
            : 'המחשבים שהתוכנה מותקנת ומחוברת בהם.'}
        </p>
        {error && (
          <div className="note err" role="alert">
            {error}
          </div>
        )}
        {released && (
          <p className="done" role="status">
            המחשב שוחרר.
          </p>
        )}
        {devices === null ? (
          <div className="wait" role="status">
            <Loader2 className="ic spin" aria-hidden /> טוענים…
          </div>
        ) : (
          <div className="rows">
            {devices.map((d) => (
              <div key={d.deviceId}>
                <div className="row">
                  <div>
                    {d.model || 'מחשב ללא שם'}
                    {(d.blocked || !d.active) && <b className="bad">{d.blocked ? 'נחסם' : 'מעל המכסה'}</b>}
                    <small>
                      נכנס לאחרונה {ago(d.lastSeenAt)}
                      {d.platform ? `, ${d.platform}` : ''}
                      {d.appVersion ? `, גרסה ${d.appVersion}` : ''}
                    </small>
                  </div>
                  <button
                    type="button"
                    disabled={busy || d.blocked}
                    title={d.blocked ? 'נחסם על ידי מנהל המערכת' : undefined}
                    onClick={() => void startRelease(d.deviceId)}
                    className="btn btn-s btn-sm"
                  >
                    {busy && target === d.deviceId ? <Loader2 className="ic spin" aria-hidden /> : 'שחרור'}
                  </button>
                </div>
                {target === d.deviceId && (
                  <div className="release">
                    <p>שלחנו קוד בן שש ספרות למייל של החשבון. הוא תקף לרבע שעה.</p>
                    <div className="actions">
                      <input
                        value={code}
                        onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        inputMode="numeric"
                        placeholder="000000"
                        aria-label="הקוד מהמייל"
                        dir="ltr"
                        className="input"
                      />
                      <button type="button" disabled={busy || code.length < 6} onClick={() => void confirm()} className="btn btn-p">
                        {busy ? 'משחררים…' : 'אישור'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTarget('')
                          setCode('')
                          setError('')
                        }}
                        className="btn btn-s"
                      >
                        ביטול
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
