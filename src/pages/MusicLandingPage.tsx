import { Link } from 'react-router-dom'
import { ToolPage } from '../components/site/ToolPage'
import screen from '../assets/screens/music.webp'
import pick from '../assets/screens/music1.webp'
import choose from '../assets/screens/music2.webp'

const L = ({ children }: { children: React.ReactNode }) => <bdi dir="ltr">{children}</bdi>

/** /music: the app's "עריכת מוזיקה" tab. Layout: components/site/ToolPage.tsx. */
export function MusicLandingPage() {
  return (
    <ToolPage
      name="music"
      tool="music"
      title="עריכת מוזיקה"
      say="מפרקים שיר לשירה, תופים, בס ושאר הכלים, שומעים כל אחד לבד, ומוציאים בדיוק את מה שהסרטון צריך."
      plan={
        <>
          כלול בתוכנית <L>Basic</L> ומעלה
        </>
      }
      screen={{ src: screen, alt: 'המסך של עריכת המוזיקה בפריימליין: ארבעה ערוצים של אותו שיר, אחד מתחת לשני' }}
      how="מהשיר למיקס"
      steps={[
        {
          title: 'בוחרים קובץ',
          text: (
            <>
              גוררים שיר או סרטון: <L>MP3</L>, <L>WAV</L>, <L>MP4</L>, <L>MOV</L> ועוד. מסרטון נלקח רק הסאונד.
            </>
          ),
          shot: { src: pick, alt: 'בחירת שיר או סרטון', part: [200, 230, 800, 260] },
        },
        {
          title: 'בוחרים לכמה ערוצים',
          text: 'שניים, ארבעה או שישה: שירה, תופים, בס, גיטרה, פסנתר ושאר הכלים. ובוחרים אם חשוב יותר הכי נקי או הכי מהר.',
          shot: { src: choose, alt: 'בחירת מספר הערוצים והאיכות', part: [0, 60, 1200, 670] },
        },
        {
          title: 'שומעים, מערבבים ומוציאים',
          text: (
            <>
              לכל ערוץ יש גל משלו, עוצמה, השתקה וסולו. בסוף שומרים ערוץ אחד או את המיקס כולו כקובץ <L>WAV</L>.
            </>
          ),
          shot: { src: screen, alt: 'ארבעת הערוצים, עם עוצמה לכל אחד', part: [560, 60, 640, 540] },
        },
      ]}
      close="איזה שיר נפרק?"
    >
      <section>
        <h2>מה עושים עם זה בעריכה</h2>
        <dl className="lines">
          <div>
            <dt>מוזיקה מתחת לדיבור</dt>
            <dd>מנמיכים את השירה או מעלימים אותה, כדי שהשיר לא יתחרה בקריינות או בראיון.</dd>
          </div>
          <div>
            <dt>רק השירה</dt>
            <dd>מבודדים את הקול מתוך השיר, כשצריך אותו בלי הליווי.</dd>
          </div>
          <div>
            <dt>ביט לחיתוכים</dt>
            <dd>משאירים תופים ובס, ומקבלים בסיס קצבי לחתוך עליו.</dd>
          </div>
          <div>
            <dt>מוזיקה מתוך סרטון</dt>
            <dd>יש לכם רק קובץ וידאו? מכניסים אותו כמו שהוא.</dd>
          </div>
        </dl>
      </section>
      <section>
        <h2>לפני שמתחילים</h2>
        <dl className="lines">
          <div>
            <dt>
              <L>Mac</L>
            </dt>
            <dd>
              שבב <L>Apple M1</L> ומעלה. אין תמיכה במחשבי <L>Intel</L>. מומלץ <L>macOS 13</L> ומעלה, וזיכרון של{' '}
              <L>16GB</L> (מינימום <L>8GB</L>). ההאצה עם <L>Neural Engine</L> ו־<L>Metal</L> אוטומטית.
            </dd>
          </div>
          <div>
            <dt>
              <L>Windows</L>
            </dt>
            <dd>
              <L>Windows 10</L> בגרסת <L>64-bit</L> ומעלה, מומלץ <L>Windows 11</L>. מעבד <L>Intel Core</L> דור 4 משנת
              2013 או <L>AMD Ryzen</L> משנת 2017 ומעלה, מומלץ <L>i7</L> או <L>Ryzen 7</L>. זיכרון של <L>16GB</L>{' '}
              (מינימום <L>8GB</L>). העיבוד רץ על המעבד.
            </dd>
          </div>
          <div>
            <dt>הורדה חד פעמית</dt>
            <dd>בפעם הראשונה יורד מנוע ההפרדה. מהפעם הבאה הוא כבר על המחשב, והשיר עצמו לא נשלח לשום שרת.</dd>
          </div>
          <div>
            <dt>כמה זמן זה לוקח</dt>
            <dd>תלוי במחשב, באורך השיר ובאיכות שבחרתם. האיכות הגבוהה לוקחת קצת יותר.</dd>
          </div>
          <div>
            <dt>כמה נקי זה יוצא</dt>
            <dd>בשירים עמוסים יכולות להישאר שאריות של כלי אחד בערוץ של כלי אחר, אז כדאי להאזין לפני שמוציאים.</dd>
          </div>
          <div>
            <dt>מכסה חודשית</dt>
            <dd>
              לפי ברירת המחדל: <L>Basic</L> עד 10 הפרדות בחודש, <L>Pro</L> עד 50, <L>Ultra</L> ללא הגבלה. הפרדה שבוטלה
              או נכשלה לא נספרת. הפרטים המעודכנים ב
              <Link className="link" to="/buy">
                דף המחירים
              </Link>
              .
            </dd>
          </div>
        </dl>
      </section>
    </ToolPage>
  )
}

export default MusicLandingPage
