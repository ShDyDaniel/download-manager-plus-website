import { Link } from 'react-router-dom'
import { Synced } from '../components/home/Scenes'
import { Ending } from '../components/site/Ending'
import { FlPage } from '../components/site/FlPage'
import { Opening } from '../components/site/Opening'
import { Part } from '../components/site/Part'
import take from '../assets/screens/sync1.webp'
import back from '../assets/screens/sync3.webp'
import '../styles/pages/tool.css'

/** /sync: the app's "סנכרון אוטומטי" tab. The timeline leaves the editing program, falls
 *  into place, and goes back. */
export function SyncLandingPage() {
  return (
    <FlPage name="sync tool-page" title="סנכרון אוטומטי">
      <Opening
        tool="sync"
        title="סנכרון אוטומטי"
        say="כמה מצלמות, כמה מיקרופונים, ואף אחד לא מחא כף. הסאונד מספיק כדי לסדר את הכול."
        note="עדיין בבטא"
      />
      <Synced title="כל קובץ למקומו">
        קצב הפריימים מזוהה לבד, והסאונד של כל קובץ מושווה לכל השאר. מה שלא נמצאה לו התאמה נצבע אדום, ולא נדחף למקום
        שלא בטוחים בו.
      </Synced>
      <section className="round">
        <div>
          <Part src={take} alt="החלון שלוקח את הטיימליין הפתוח מתוכנת העריכה" part={[376, 282, 446, 236]} />
          <h2>יוצא מתוכנת העריכה</h2>
          <p>
            שמים בטיימליין את כל החומרים בלי לסדר, ופריימליין לוקחת אותו ישר מ־<bdi dir="ltr">DaVinci Resolve</bdi> או מ־
            <bdi dir="ltr">Premiere Pro</bdi>. אפשר גם לגרור קובץ <bdi dir="ltr">XML</bdi> או <bdi dir="ltr">FCPXML</bdi>.
          </p>
        </div>
        <div>
          <Part src={back} alt="החלון שמכניס את הטיימליין המסונכרן לתוכנת העריכה" part={[376, 282, 446, 236]} />
          <h2>וחוזר אליה מסונכרן</h2>
          <p>
            הוא נכנס לפרויקט הפתוח בתור טיימליין חדש, והמקורי נשאר כמו שהיה. מי שמעדיף שומר קובץ ומייבא בעצמו.
          </p>
        </div>
      </section>
      <div className="wrap talk">
        <p>
          זה עובד גם כשהקלטה אחת ארוכה והמצלמות נדלקות ונכבות, וגם כשהשעון של אחד המכשירים זז לאט: את הסטייה הזאת
          אפשר לתקן בייצוא. שום קובץ לא עולה לאינטרנט, הכול נעשה על המחשב שלכם.
        </p>
        <p>
          נתקלתם בקליפ שלא הסתנכרן נכון?{' '}
          <Link className="link" to="/contact">
            ספרו לנו
          </Link>
          , ככה הסנכרון משתפר.
        </p>
      </div>
      <Ending tier="pro">הסנכרון כלול</Ending>
    </FlPage>
  )
}

export default SyncLandingPage
