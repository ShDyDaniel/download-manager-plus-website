import { ToolPage } from '../components/site/ToolPage'
import screen from '../assets/screens/revisions.webp'
import list from '../assets/screens/rlist.webp'
import client from '../assets/screens/client.webp'
import handing from '../assets/screens/dnew.webp'
import handed from '../assets/screens/dlist.webp'

/** /collab: revision rounds and client delivery. Layout: components/site/ToolPage.tsx. */
export function CollabLandingPage() {
  return (
    <ToolPage
      name="collab"
      tool="revisions"
      title="סבבי תיקונים ומסירה ללקוח"
      say="הלקוח צופה בקישור ומעיר על הסרטון עצמו, על השנייה המדויקת. כשהכול מאושר, הוא מקבל את הגרסה הסופית בקישור נקי."
      plan={
        <>
          כלול בתוכנית <bdi dir="ltr">Basic</bdi> ומעלה
        </>
      }
      screen={{ src: screen, alt: 'המסך של סבבי התיקונים בפריימליין: רשימת ההערות של הלקוח לצד הסרטון' }}
      how="מסבב ראשון למסירה סופית"
      steps={[
        {
          title: 'שולחים קישור',
          text: 'יוצרים פרויקט, מעלים את הסרטון ושולחים ללקוח קישור צפייה פרטי. רואים מי מחכה לכם ומה נמצא אצל הלקוח.',
          shot: { src: list, alt: 'כל הפרויקטים, לפי מי שמחכה לתשובה', part: [310, 20, 890, 690] },
        },
        {
          title: 'הלקוח מעיר',
          text: 'הוא פותח את הקישור בדפדפן, גם בטלפון, בלי להתקין ובלי להירשם. עוצר על הרגע המדויק וכותב, מצייר על הפריים או מקליט הערה קולית.',
          shot: { src: client, alt: 'הדף שהלקוח רואה: הסרטון, וההערות שלו לפי זמן' },
        },
        {
          title: 'מעלים סבב חדש',
          text: 'עוברים על ההערות לפי הזמן, מתקנים ומעלים סבב. הוא עולה באותו קישור, והסבבים הישנים ננעלים, כך שתמיד ברור מה הגרסה האחרונה.',
          shot: { src: screen, alt: 'רשימת ההערות של הלקוח, עם מה שכבר טופל', part: [560, 60, 640, 590] },
        },
        {
          title: 'מוסרים',
          text: 'הגרסה הסופית נשלחת בקישור משלה, עם תוקף שאתם בוחרים וסיסמה אם רוצים. הלקוח צופה ומוריד את הקובץ המלא.',
          shot: { src: handing, alt: 'מסירה חדשה: שם, תוקף וסיסמה', part: [120, 210, 940, 420] },
        },
        {
          title: 'יודעים מה נסגר ומתי',
          text: 'כל המסירות במקום אחד, עם הזמן שנשאר לכל קישור. כשהוא נגמר הקישור נסגר והמקום מתפנה.',
          shot: { src: handed, alt: 'כל המסירות והזמן שנשאר להן', part: [0, 92, 1200, 350] },
        },
      ]}
      close="הלקוח הבא יאהב את זה"
    >
      <section>
        <h2>טוב לדעת</h2>
        <ul className="facts">
          <li>סימן מים עם המייל של הצופה על כל פריים. פועל כברירת מחדל, ואפשר לכבות אותו בכל פרויקט</li>
          <li>הסרטון מתחיל לנגן תוך כדי טעינה, גם כשהקובץ כבד</li>
          <li>
            קישור המסירה פתוח <bdi dir="ltr">3</bdi>, <bdi dir="ltr">7</bdi> או <bdi dir="ltr">14</bdi> ימים
          </li>
          <li>הקבצים נשמרים בענן של פריימליין, ונספרים באחסון של התוכנית שלכם</li>
        </ul>
      </section>
    </ToolPage>
  )
}

export default CollabLandingPage
