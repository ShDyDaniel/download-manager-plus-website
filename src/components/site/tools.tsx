import type { ComponentType } from 'react'
import type { IconProps } from './icons'
import { ArrowLeftRight, AudioWaveform, Captions, Clock, Download, FileText, Film, MessageSquare, Music2, Send } from './icons'

export type ToolKey =
  | 'quotes' | 'downloads' | 'youtube' | 'sync' | 'transcribe'
  | 'music' | 'convert' | 'revisions' | 'deliveries' | 'timetrack'

/** The app's tabs, with their names and in their order: the order of the work itself. A tool
 *  leads to its own page, or to its scene on the home page. */
export const TOOLS: { key: ToolKey; label: string; icon: ComponentType<IconProps>; to: string }[] = [
  { key: 'quotes', label: 'הצעות מחיר', icon: FileText, to: '/#tool-quotes' },
  { key: 'downloads', label: 'ניהול הורדות', icon: Download, to: '/#tool-downloads' },
  { key: 'youtube', label: 'הורדת קבצים', icon: Film, to: '/#tool-youtube' },
  { key: 'sync', label: 'סנכרון אוטומטי', icon: AudioWaveform, to: '/sync' },
  { key: 'transcribe', label: 'תמלול חכם', icon: Captions, to: '/#tool-transcribe' },
  { key: 'music', label: 'עריכת מוזיקה', icon: Music2, to: '/music' },
  { key: 'convert', label: 'המרת קבצים', icon: ArrowLeftRight, to: '/#tool-convert' },
  { key: 'revisions', label: 'סבבי תיקונים', icon: MessageSquare, to: '/collab' },
  { key: 'deliveries', label: 'מסירה ללקוח', icon: Send, to: '/#tool-deliveries' },
  { key: 'timetrack', label: 'זמן עבודה', icon: Clock, to: '/#tool-timetrack' },
]
