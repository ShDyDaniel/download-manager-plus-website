import type { ComponentType, ReactNode } from 'react'
import type { IconProps } from './icons'
import {
  ArrowLeftRight, AudioWaveform, Captions, Clock, Download, FileText, Film, MessageSquare, Music2, Send,
} from './icons'
import convert from '../../assets/screens/convert.webp'
import deliveries from '../../assets/screens/deliveries.webp'
import downloads from '../../assets/screens/downloads.webp'
import music from '../../assets/screens/music.webp'
import quotes from '../../assets/screens/quotes.webp'
import revisions from '../../assets/screens/revisions.webp'
import sync from '../../assets/screens/sync.webp'
import timetrack from '../../assets/screens/timetrack.webp'
import transcribe from '../../assets/screens/transcribe.webp'
import youtube from '../../assets/screens/youtube.webp'

export type ToolKey =
  | 'quotes' | 'downloads' | 'youtube' | 'sync' | 'transcribe'
  | 'music' | 'convert' | 'revisions' | 'deliveries' | 'timetrack'

export interface Tool {
  key: ToolKey
  /** Its name in the app's own tab bar. */
  label: string
  icon: ComponentType<IconProps>
  /** One sentence, under the headline and in its place on the home page. */
  say: string
  facts: ReactNode[]
  /** A page of its own. */
  to?: { path: string; label: string }
  /** A real screen of the app, 1200 by 800, and the part of it a phone shows. */
  screen: string
  part: [x: number, y: number, w: number, h: number]
}

const L = ({ children }: { children: ReactNode }) => <bdi dir="ltr">{children}</bdi>

/** The app's tabs, in the app's order: the order of the work itself. */
export const TOOLS: Tool[] = [
  {
    key: 'quotes', label: 'הצעות מחיר', icon: FileText, screen: quotes, part: [622, 92, 572, 556],
    say: 'בוחרים ימי צילום, עריכה ותוספות, והלקוח מקבל מסמך מסודר עם הסכום.',
    facts: ['מחירון שמכיר את מחירי השוק בישראל', 'יועץ שמציע מחיר לפי מה שהלקוח ביקש', 'פירוט מלא או רק הסכום, עם הלוגו שלכם'],
  },
  {
    key: 'downloads', label: 'ניהול הורדות', icon: Download, screen: downloads, part: [225, 170, 750, 430],
    say: 'כל קובץ שיורד מהדפדפן נכנס לבד לתיקייה הנכונה של הפרויקט שעובדים עליו.',
    facts: ['שירים, אפקטים, סרטונים ותמונות, כל אחד למקום שלו', 'שיר ואפקט מזוהים לפי הצליל, לא לפי השם', 'מה שכבר היה בתיקיית ההורדות נשאר במקום'],
  },
  {
    key: 'youtube', label: 'הורדת קבצים', icon: Film, screen: youtube, part: [90, 180, 1020, 520],
    say: 'מדביקים קישור, בוחרים איכות, והקובץ מגיע בפורמט שתוכנת העריכה פותחת.',
    facts: ['סרטון שלם, קטע ממנו או רק הסאונד', <>תיקיות שלמות מ־<L>Google Drive</L></>, 'מורידים רק תוכן שיש לכם זכות להשתמש בו'],
  },
  {
    key: 'sync', label: 'סנכרון אוטומטי', icon: AudioWaveform, screen: sync, part: [0, 60, 740, 600],
    say: 'כל המצלמות והמיקרופונים מסתדרים לפי הסאונד, בלי קלאפר.',
    facts: ['חוזר לתוכנת העריכה כטיימליין מוכן', 'מתקן סטייה של שעון בין מכשירים', 'קובץ שלא נמצאה לו התאמה מסומן, ולא נדחף בכוח'],
    to: { path: '/sync', label: 'עוד על הסנכרון' },
  },
  {
    key: 'transcribe', label: 'תמלול חכם', icon: Captions, screen: transcribe, part: [566, 50, 634, 500],
    say: 'תמלול בעברית שרץ על המחשב שלכם, והכתוביות נכנסות ישר לטיימליין.',
    facts: ['מפריד בין הדוברים', 'מסמן מילים שלא נשמעו ברור', 'עורכים ומנגנים את הכתוביות באותו מסך'],
    to: { path: '/glossary', label: 'חבילות מונחים מקצועיים' },
  },
  {
    key: 'music', label: 'עריכת מוזיקה', icon: Music2, screen: music, part: [560, 60, 640, 540],
    say: 'שירה, תופים, בס ושאר הכלים, כל אחד בערוץ משלו.',
    facts: ['מנגנים הכול יחד ומערבבים מחדש', 'עובד גם על סרטון', 'השיר לא נשלח לשום שרת'],
    to: { path: '/music', label: 'עוד על עריכת מוזיקה' },
  },
  {
    key: 'convert', label: 'המרת קבצים', icon: ArrowLeftRight, screen: convert, part: [10, 200, 1000, 520],
    say: 'סרטון כבד יוצא קל יותר ונראה אותו דבר, וכל קובץ עובר לפורמט אחר.',
    facts: ['כיווץ שבוחר לבד את המשקל הנמוך ביותר בלי לפגוע בתמונה', 'או משקל מדויק שקבעתם', 'וידאו, סאונד ותמונות, כמה קבצים ביחד'],
  },
  {
    key: 'revisions', label: 'סבבי תיקונים', icon: MessageSquare, screen: revisions, part: [560, 60, 640, 590],
    say: 'הלקוח עוצר על הפריים, כותב או מצייר עליו, ואתם מקבלים רשימה לפי זמן.',
    facts: ['הלקוח נכנס בקישור, בלי להירשם', 'גם הקלטה קולית', 'סבב חדש עולה באותו קישור'],
    to: { path: '/collab', label: 'עוד על תיקונים ומסירה' },
  },
  {
    key: 'deliveries', label: 'מסירה ללקוח', icon: Send, screen: deliveries, part: [230, 90, 740, 600],
    say: 'הסרטון הסופי עולה, והלקוח צופה ומוריד בקישור אחד.',
    facts: ['הקישור נסגר אחרי שלושה, שבעה או ארבעה עשר ימים', 'אפשר להוסיף סיסמה', 'עובד גם מהטלפון, בלי להתקין כלום'],
    to: { path: '/collab', label: 'עוד על תיקונים ומסירה' },
  },
  {
    key: 'timetrack', label: 'זמן עבודה', icon: Clock, screen: timetrack, part: [270, 40, 660, 480],
    say: 'השעות נספרות לבד בזמן העריכה, לכל פרויקט בנפרד.',
    facts: ['רואים כמה הלך על עריכה, צבע, סאונד וחיפוש חומרים', 'פירוט לפי ימים', 'דוח מוכן ללקוח עם הסכום'],
  },
]
export const TOOL = Object.fromEntries(TOOLS.map((t) => [t.key, t])) as Record<ToolKey, Tool>
