import { useEffect, useRef, useState } from 'react'
import { Closing } from '../components/site/Closing'
import { useDownload } from '../components/site/DownloadGate'
import { FlPage } from '../components/site/FlPage'
import { Part } from '../components/site/ToolPage'
import { Live } from '../components/live/Live'
import dict from '../assets/screens/dict.webp'
import '../styles/pages/glossary.css'

/**
 * /glossary — קטלוג חבילות-המונחים לתמלול.
 *
 * הדף הוא *תצוגה* בלבד: ההפעלה עצמה קורית בתוך התוכנה, כי שם נשמרת
 * ההגדרה ושם רץ המנוע. התפקיד של הדף הוא להראות מה קיים ומה בדיוק ייכנס
 * — שקיפות מלאה, כי חבילה משנה את הטקסט שהמשתמש מקבל.
 *
 * הנתונים נמשכים מאותו endpoint שהאפליקציה קוראת, כדי שלא תהיה גרסה
 * שנייה של הרשימה שתתיישן. כל חבילה שהשרת מחזיר מוצגת — אין סינון בקוד.
 */
interface Pack {
  id: string
  name: string
  description: string
  terms: string[]
}

/** How many terms a list shows before "כל הרשימה". */
const PREVIEW = 14

export function GlossaryPacksPage() {
  const { requestDownload } = useDownload()
  const [packs, setPacks] = useState<Pack[] | null>(null)
  // One full list open at a time.
  const [open, setOpen] = useState<string | null>(null)
  const said = useRef<HTMLDivElement>(null)

  useEffect(() => {
    fetch('/api/revisions?action=glossary-packs')
      .then((r) => r.json())
      .then((j) => setPacks(Array.isArray(j?.packs) ? j.packs : []))
      .catch(() => setPacks([]))
  }, [])

  return (
    <FlPage name="glossary tool-page" title="חבילות מונחים לתמלול">
      <div className="open">
        <Live tool="transcribe" clear={said} />
        <div className="said" ref={said}>
          <h1>חבילות מונחים לתמלול</h1>
          <p className="say">
            תמלול רגיל לא מכיר את המילים של התחום שלכם, ומנחש אותן לפי הצליל. חבילה היא רשימה של שמות ומונחים:
            מוסיפים אותה פעם אחת, וכל התמלולים הבאים כותבים אותם נכון.
          </p>
          <p className="fine">
            חלק מהתמלול המתקדם, בתוכנית <bdi dir="ltr">Pro</bdi> ומעלה
          </p>
        </div>
      </div>

      <div className="wrap">
        <section className="packs">
          <h2>הרשימות</h2>
          {packs === null && (
            <div className="loading" role="status" aria-label="טוען את הרשימות">
              <span className="spin" />
            </div>
          )}
          {packs?.length === 0 && <p className="muted">הרשימות אינן זמינות כרגע. נסו לרענן בעוד רגע.</p>}
          {packs?.map((p) => {
            const isOpen = open === p.id
            const more = p.terms.length - PREVIEW
            const listId = `gl-terms-${p.id}`
            return (
              <article className="pack" key={p.id}>
                <div>
                  <h3>{p.name}</h3>
                  <p>{p.description}</p>
                  {/* פותח את התוכנה ומפעיל את הקטגוריה. הקישור נושא מזהה
                      בלבד — המונחים נמשכים מהשרת, כך שאי-אפשר להזריק
                      מילים למילון דרך URL. */}
                  <a className="btn btn-s" href={`dmplus://glossary?pack=${encodeURIComponent(p.id)}`}>
                    הוספה לתוכנה
                  </a>
                </div>
                <div>
                  <ul className={isOpen ? 'terms all' : 'terms'} id={listId} aria-label={`המונחים ברשימה ${p.name}`}>
                    {(isOpen ? p.terms : p.terms.slice(0, PREVIEW)).map((t, i) => (
                      <li key={i}>{t}</li>
                    ))}
                  </ul>
                  {more > 0 ? (
                    <button
                      type="button"
                      className="link"
                      aria-expanded={isOpen}
                      aria-controls={listId}
                      onClick={() => setOpen(isOpen ? null : p.id)}
                    >
                      {isOpen ? 'הסתרת הרשימה' : `כל הרשימה, ${p.terms.length} מונחים`}
                    </button>
                  ) : (
                    <p className="count">{p.terms.length === 1 ? 'מונח אחד' : `${p.terms.length} מונחים`}</p>
                  )}
                </div>
              </article>
            )
          })}
          {packs && packs.length > 0 && (
            <p className="aside">
              ״הוספה לתוכנה״ פותח את פריימליין במחשב ומוסיף את הרשימה. עוד אין לכם את התוכנה?{' '}
              <button type="button" className="link" onClick={() => requestDownload()}>
                להורדה
              </button>
            </p>
          )}
        </section>

        <section>
          <h2>איך מפעילים</h2>
          <ol className="how">
            <li>
              <div>
                <h3>במילון האישי</h3>
                <p>
                  לוחצים כאן על ״הוספה לתוכנה״, או פותחים בטאב ״תמלול חכם״ את ההגדרות ומשם את המילון האישי. הרשימות
                  מחכות שם, לצד המילים שהוספתם בעצמכם.
                </p>
                <p>הרשימות מתעדכנות מהשרת. מונח שנוסף או תוקן מגיע אליכם לבד.</p>
              </div>
              <Part src={dict} alt="המילון האישי בתוכנה, עם שלוש מילים שנוספו ורשימה מוכנה מסומנת" part={[340, 120, 520, 560]} />
            </li>
          </ol>
        </section>
      </div>

      <Closing tool="transcribe" title="שהתמלול יכיר גם את המילים שלכם" />
    </FlPage>
  )
}

export default GlossaryPacksPage
