import { AlertTriangle, Bug, Check, Heading, Lock, Plus, Sparkles, TrendingUp, Wrench, Zap, type LucideIcon } from 'lucide-react'

/** The marks a line of release notes can start with. The app's update screen
 *  has the same table (src/lib/releaseNotes.ts there): change both together.
 *  Versions up to 1.9.553 show the character itself, so each one has to make
 *  sense as plain text too. */
export interface NoteMark {
  char: string
  label: string
  icon?: LucideIcon
}

export const NOTE_MARKS: NoteMark[] = [
  { char: '■', label: 'כותרת', icon: Heading },
  { char: '•', label: 'וי', icon: Check },
  { char: '+', label: 'פלוס', icon: Plus },
  { char: '✨', label: 'חדש', icon: Sparkles },
  { char: '📈', label: 'שיפור', icon: TrendingUp },
  { char: '🐞', label: 'תיקון באג', icon: Bug },
  { char: '🔧', label: 'תיקון', icon: Wrench },
  { char: '⚡', label: 'מהיר יותר', icon: Zap },
  { char: '🔒', label: 'אבטחה', icon: Lock },
  { char: '⚠️', label: 'חשוב', icon: AlertTriangle },
  { char: '◦', label: 'נקודה' },
]

export interface NoteLine {
  text: string
  /** Our own icon, a dot, or any other emoji shown as it was typed. */
  mark: { icon: LucideIcon } | { dot: true } | { emoji: string } | null
  /** A title over the lines below it, bigger than they are. */
  heading?: boolean
}

const EMOJI = /^(\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*)\s*(.*)$/u
const bare = (s: string) => s.replace(/\uFE0F/g, '')

export function parseNotes(notes: string): NoteLine[] {
  return notes
    .split('\n')
    .map((raw): NoteLine => {
      const line = raw.trim()
      const plain = line.match(/^(?:[•\-*>]\s+|[✓✔]\uFE0F?\s*)(.+)$/u)
      if (plain) return { text: plain[1], mark: { icon: Check } }
      const plus = line.match(/^\+\s+(.+)$/)
      if (plus) return { text: plus[1], mark: { icon: Plus } }
      const title = line.match(/^(?:■|#+)\s*(.+)$/)
      if (title) return { text: title[1], mark: null, heading: true }
      const dot = line.match(/^◦\s*(.+)$/)
      if (dot) return { text: dot[1], mark: { dot: true } }
      const e = line.match(EMOJI)
      if (e) {
        const known = NOTE_MARKS.find((m) => m.icon && bare(m.char) === bare(e[1]))
        return { text: e[2], mark: known?.icon ? { icon: known.icon } : { emoji: e[1] } }
      }
      return { text: line, mark: null }
    })
    .filter((l) => l.text)
}

/** Puts `char` at the start of every line the selection touches, instead of
 *  the mark that was there ('' takes it off). */
export function setMark(notes: string, from: number, to: number, char: string): { notes: string; from: number; to: number } {
  const a = notes.lastIndexOf('\n', from - 1) + 1
  const end = notes.indexOf('\n', to)
  const b = end < 0 ? notes.length : end
  const lines = notes.slice(a, b).split('\n')
  const next = lines
    .map((l) => {
      if (!l.trim() && lines.length > 1) return l
      const text = l.trim().replace(/^(?:[•\-*+>◦■](?:\s+|$)|#+\s+|[✓✔]\uFE0F?\s*)/u, '')
      const rest = text === l.trim() ? (text.match(EMOJI)?.[2] ?? text) : text
      return char ? `${char} ${rest}` : rest
    })
    .join('\n')
  const cursor = a + next.length
  return { notes: notes.slice(0, a) + next + notes.slice(b), from: lines.length > 1 ? a : cursor, to: cursor }
}
