import { Handed, Marked } from '../components/home/Scenes'
import { Ending } from '../components/site/Ending'
import { FlPage } from '../components/site/FlPage'
import { Opening } from '../components/site/Opening'
import { Part } from '../components/site/Part'
import list from '../assets/screens/rlist.webp'
import handing from '../assets/screens/dnew.webp'
import '../styles/pages/tool.css'

/** /collab: revision rounds, and the delivery that ends them. */
export function CollabLandingPage() {
  return (
    <FlPage name="collab tool-page" title="סבבי תיקונים ומסירה ללקוח">
      <Opening
        tool="revisions"
        title={
          <>
            סבבי תיקונים
            <br />
            ומסירה ללקוח
          </>
        }
        say="ההערות של הלקוח על הסרטון עצמו, ולא בעשרים הודעות בוואטסאפ."
        note="שבעה ימי ניסיון, בלי כרטיס אשראי"
      />
      <Marked />
      <section className="aslant">
        <Part src={list} alt="כל הפרויקטים: מה מחכה לכם ומה נמצא אצל הלקוח" part={[310, 104, 890, 600]} phone={[596, 104, 584, 356]} />
        <div>
          <h2>יודעים מי מחכה למי</h2>
          <p>
            פרויקטים שהלקוח סיים לעבור עליהם עולים למעלה. כל סבב חדש עולה לאותו קישור, והסבבים הישנים ננעלים, כך שתמיד ברור
            מה הגרסה האחרונה.
          </p>
        </div>
      </section>
      <Handed />
      <section className="aslant over">
        <Part src={handing} alt="מסירה חדשה: סרטון, שם, כמה זמן הקישור פעיל וסיסמה" part={[120, 210, 940, 420]} phone={[148, 232, 424, 350]} />
        <div>
          <h2>נסגר כשאתם מחליטים</h2>
          <p>
            הקישור פעיל שלושה ימים, שבוע או שבועיים, ואז נסגר והמקום מתפנה. אפשר להוסיף סיסמה, ואפשר למסור גם קובץ שכבר
            יושב ב־<bdi dir="ltr">Google Drive</bdi>.
          </p>
        </div>
      </section>
      <div className="wrap talk">
        <p>
          על כל פריים רץ סימן מים עם המייל של מי שצופה. הוא פועל כברירת מחדל, ואפשר לכבות אותו בכל פרויקט. הסרטון מתחיל לנגן
          לפני שכולו ירד, גם כשהקובץ כבד.
        </p>
        <p>הקבצים נשמרים בענן של פריימליין, ונספרים באחסון של המסלול שלכם.</p>
      </div>
      <Ending tier="basic">סבבי התיקונים והמסירה כלולים</Ending>
    </FlPage>
  )
}

export default CollabLandingPage
