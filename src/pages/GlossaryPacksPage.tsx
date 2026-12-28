import { useEffect, useState } from 'react'
import { Ending } from '../components/site/Ending'
import { useDownload } from '../components/site/DownloadGate'
import { FlPage } from '../components/site/FlPage'
import { Opening } from '../components/site/Opening'
import { Part } from '../components/site/Part'
import dict from '../assets/screens/dict.webp'
import '../styles/pages/tool.css'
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
const PREVIEW = 24

export function GlossaryPacksPage() {
  const { requestDownload } = useDownload()
  const [packs, setPacks] = useState<Pack[] | null>(null)
  // One full list open at a time.
  const [open, setOpen] = useState<string | null>(null)

  useEffect(() => {
    fetch('/api/revisions?action=glossary-packs')
      .then((r) => r.json())
      .then((j) => setPacks(Array.isArray(j?.packs) ? j.packs : []))
      .catch(() => setPacks([]))
  }, [])

  return (
    <FlPage name="glossary tool-page" title="חבילות מונחים לתמלול">
      <Opening
        tool="transcribe"
        title={
          <>
            שהתמלול יכיר
            <br />
            את המילים שלכם
          </>
        }
        say="כל תחום והמילים שלו. מוסיפים רשימה פעם אחת, והתמלול כותב אותן נכון במקום לנחש לפי הצליל."
        note="לתמלול המתקדם, במסלול Pro ומעלה"
      />

      <div className="wrap packs">
        {packs === null && (
          <div className="loading" role="status" aria-label="טוען את הרשימות">
            <span className="spin" />
          </div>
        )}
        {packs?.length === 0 && <p className="muted">הרשימות אינן זמינות כרגע. נסו לרענן בעוד רגע.</p>}
        {packs?.map((p) => {
          const isOpen = open === p.id
          const more = p.terms.length > PREVIEW
          const listId = `gl-terms-${p.id}`
          return (
            <article className="pack" key={p.id}>
              <header>
                <h2>{p.name}</h2>
                {/* פותח את התוכנה ומפעיל את הקטגוריה. הקישור נושא מזהה
                    בלבד — המונחים נמשכים מהשרת, כך שאי-אפשר להזריק
                    מילים למילון דרך URL. */}
                <a className="btn btn-s" href={`dmplus://glossary?pack=${encodeURIComponent(p.id)}`}>
                  הוספה לתוכנה
                </a>
              </header>
              <ul id={listId} aria-label={p.description}>
                {(isOpen ? p.terms : p.terms.slice(0, PREVIEW)).map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
                {more && (
                  <li>
                    <button type="button" className="link" aria-expanded={isOpen} aria-controls={listId} onClick={() => setOpen(isOpen ? null : p.id)}>
                      {isOpen ? 'פחות' : `ועוד ${p.terms.length - PREVIEW}`}
                    </button>
                  </li>
                )}
              </ul>
            </article>
          )
        })}
      </div>

      <section className="aslant">
        <Part src={dict} alt="המילון האישי בתוכנה, עם שלוש מילים שנוספו ורשימה מוכנה מסומנת" part={[367, 157, 466, 486]} />
        <div>
          <h2>והמילים שרק אתם מכירים</h2>
          <p>
            שמות של לקוחות, מקומות ומותגים מוסיפים לבד במילון האישי, בהגדרות של ״תמלול חכם״. הרשימות המוכנות מחכות באותו מקום,
            ומתעדכנות לבד כשמונח נוסף או מתוקן.
          </p>
          <p>
            ״הוספה לתוכנה״ פותח את פריימליין במחשב. עוד אין לכם אותה?{' '}
            <button type="button" className="link" onClick={() => requestDownload()}>
              להורדה
            </button>
          </p>
        </div>
      </section>
      <Ending tier="pro">התמלול המתקדם כלול</Ending>
    </FlPage>
  )
}

export default GlossaryPacksPage
