import { Link } from 'react-router-dom'
import { ToolPage } from '../components/site/ToolPage'
import screen from '../assets/screens/sync.webp'
import take from '../assets/screens/sync1.webp'
import before from '../assets/screens/sync2.webp'
import back from '../assets/screens/sync3.webp'

/** /sync: the app's "סנכרון אוטומטי" tab. Layout: components/site/ToolPage.tsx. */
export function SyncLandingPage() {
  return (
    <ToolPage
      name="sync"
      tool="sync"
      title="סנכרון אוטומטי"
      say="הסרטות מכמה מצלמות ומיקרופונים חיצוניים מסתדרות על ציר זמן אחד, לפי הסאונד. בלי קלאפר ובלי לגרור קליפים ביד."
      plan={
        <>
          כלול בתוכנית <bdi dir="ltr">Pro</bdi> ומעלה. עדיין בבטא
        </>
      }
      screen={{ src: screen, alt: 'המסך של הסנכרון בפריימליין: שלוש מצלמות ושלוש הקלטות, מסונכרנות על ציר זמן אחד' }}
      how="מתוכנת העריכה וחזרה אליה"
      steps={[
        {
          title: 'לוקחים את הטיימליין',
          text: (
            <>
              שמים בתוכנת העריכה את החומרים מכל המצלמות והמיקרופונים, בלי לסדר. פריימליין לוקחת את הטיימליין הפתוח
              ישר מ־<bdi dir="ltr">DaVinci Resolve</bdi> או מ־<bdi dir="ltr">Premiere Pro</bdi>, ואפשר גם לגרור קובץ{' '}
              <bdi dir="ltr">XML</bdi> או <bdi dir="ltr">FCPXML</bdi>.
            </>
          ),
          shot: { src: take, alt: 'החלון שלוקח את הטיימליין הפתוח מתוכנת העריכה', part: [330, 230, 540, 330] },
        },
        {
          title: 'המערכת מקשיבה',
          text: 'קצב הפריימים מזוהה לבד. הסאונד של כל קובץ מושווה לכל השאר, וכל אחד עובר למקום שלו.',
          shot: { src: before, alt: 'הטיימליין לפני הסנכרון: כל קובץ במקום שבו הונח', part: [0, 100, 1200, 600] },
        },
        {
          title: 'חוזרים לערוך',
          text: 'הטיימליין המסונכרן נכנס לפרויקט הפתוח בתור טיימליין חדש, והמקורי נשאר כמו שהיה. אפשר גם רק לשמור קובץ.',
          shot: { src: back, alt: 'החלון שמכניס את הטיימליין המסונכרן לתוכנת העריכה', part: [330, 230, 540, 330] },
        },
      ]}
      close="שנתחיל לסנכרן?"
    >
      <section>
        <h2>טוב לדעת</h2>
        <ul className="facts">
          <li>כמה מצלמות שצילמו את אותו אירוע, מולטיקאם</li>
          <li>סאונד נקי ממיקרופון חיצוני מתחבר לווידאו</li>
          <li>הקלטה ארוכה שהשעון שלה זז לאט מתוקנת בייצוא</li>
          <li>קובץ בלי התאמה מסומן באדום, ולא נדחף למקום שלא בטוחים בו</li>
          <li>קצב הפריימים מזוהה לבד</li>
          <li>הקבצים לא עולים לשום מקום, הכול רץ על המחשב</li>
        </ul>
        <p className="aside">
          הסנכרון עדיין בבטא. הוא עובד, ואנחנו ממשיכים לשפר אותו. נתקלתם בקליפ שלא הסתנכרן נכון?{' '}
          <Link className="link" to="/contact">
            ספרו לנו
          </Link>
        </p>
      </section>
    </ToolPage>
  )
}

export default SyncLandingPage
