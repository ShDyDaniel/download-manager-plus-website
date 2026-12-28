import type { ReactNode } from 'react'
import { Ending } from '../components/site/Ending'
import { FlPage } from '../components/site/FlPage'
import { Opening } from '../components/site/Opening'
import { Part } from '../components/site/Part'
import mixer from '../assets/screens/music.webp'
import choose from '../assets/screens/music2.webp'
import '../styles/pages/tool.css'

const L = ({ children }: { children: ReactNode }) => <bdi dir="ltr">{children}</bdi>

/** The channels as the app shows them: each has its colour, its own sound (a row of the real
 *  mixer, from y of the screen) and what one does with it. */
const CHANNELS: { name: string; ink: string; y: number; say: string }[] = [
  { name: 'שירה', ink: '#eba35c', y: 142, say: 'מנמיכים או מעלימים אותה כשמישהו מדבר, או לוקחים רק אותה.' },
  { name: 'תופים', ink: '#e27d83', y: 275, say: 'משאירים אותם עם הבס, ומקבלים קצב לחתוך עליו.' },
  { name: 'בס', ink: '#6da7e0', y: 408, say: 'מחזירים קצת ממנו בסוף, כשהקריינות נגמרת.' },
  { name: 'שאר הכלים', ink: '#9da2b8', y: 540, say: 'רקע נקי, בלי מילים ובלי ביט.' },
]

/** /music: the app's "עריכת מוזיקה" tab. Its mixer is the page. */
export function MusicLandingPage() {
  return (
    <FlPage name="music tool-page" title="עריכת מוזיקה">
      <Opening
        tool="music"
        title="עריכת מוזיקה"
        say="שיר אחד נכנס, וכל כלי יוצא ממנו לבד: שירה, תופים, בס וכל השאר."
        note="שבעה ימי ניסיון, בלי כרטיס אשראי"
      />
      <section className="mixer">
        <h2>מה עושים עם זה בעריכה</h2>
        {CHANNELS.map((c) => (
          <div key={c.name}>
            <div>
              <h3 style={{ color: c.ink }}>{c.name}</h3>
              <p>{c.say}</p>
            </div>
            <Part src={mixer} alt="" part={[34, c.y, 897, 120]} phone={[130, c.y, 560, 120]} />
          </div>
        ))}
        <p>ואז שומרים ערוץ אחד או את כל המיקס, כקובץ <L>WAV</L>.</p>
      </section>
      <section className="aslant">
        <Part src={choose} alt="השיר לפני ההפרדה: הגל, התדרים, ובחירה לכמה ערוצים לפרק" part={[0, 60, 1200, 650]} phone={[720, 228, 460, 414]} />
        <div>
          <h2>שניים, ארבעה או שישה</h2>
          <p>
            שירה וליווי, או גם תופים, בס, גיטרה ופסנתר. גוררים שיר או סרטון, מחליטים אם חשוב יותר הכי נקי או הכי מהר,
            וזהו.
          </p>
        </div>
      </section>
      <div className="wrap talk">
        <p>
          ההפרדה רצה על המחשב שלכם, והשיר לא נשלח לשום שרת. בפעם הראשונה יורד המנוע, ומהפעם הבאה הוא כבר שם. כמה זמן זה
          לוקח תלוי במחשב ובאורך השיר.
        </p>
        <p>
          בשירים עמוסים יכולה להישאר שארית של כלי אחד בערוץ של כלי אחר, אז כדאי להאזין לפני ששומרים.
        </p>
        <details>
          <summary>מה צריך שיהיה במחשב, וכמה הפרדות יש בחודש</summary>
          <p>
            <L>Mac</L> עם שבב <L>M1</L> ומעלה, מומלץ <L>macOS 13</L> ומעלה. אין תמיכה במחשבי <L>Intel</L>. ההאצה עם{' '}
            <L>Neural Engine</L> ו־<L>Metal</L> אוטומטית.
          </p>
          <p>
            <L>Windows 10</L> בגרסת <L>64-bit</L> ומעלה, מומלץ <L>Windows 11</L>. מעבד <L>Intel Core</L> דור 4 משנת 2013
            או <L>AMD Ryzen</L> משנת 2017 ומעלה, מומלץ <L>i7</L> או <L>Ryzen 7</L>. העיבוד רץ על המעבד.
          </p>
          <p>
            בשניהם זיכרון של <L>16GB</L>, ומינימום <L>8GB</L>.
          </p>
          <p>
            לפי ברירת המחדל: עד 10 הפרדות בחודש ב־<L>Basic</L>, עד 50 ב־<L>Pro</L>, וללא הגבלה ב־<L>Ultra</L>. הפרדה
            שבוטלה או נכשלה לא נספרת.
          </p>
        </details>
      </div>
      <Ending tier="basic">עריכת המוזיקה כלולה</Ending>
    </FlPage>
  )
}

export default MusicLandingPage
