import { Link } from 'react-router-dom'
import { FlPage } from '../components/site/FlPage'
import { Gate } from '../components/site/Gate'

/** An address the site does not have: an old link, or one that was typed wrong. */
export default function NotFoundPage() {
  return (
    <FlPage name="not-found" title="העמוד לא נמצא">
      <Gate marks>
        <div className="dialog">
          <div className="form">
            <h1>העמוד לא נמצא</h1>
            <p className="say">אולי הקישור ישן, ואולי נפלה טעות בכתובת.</p>
            <Link className="btn btn-p btn-block" to="/">
              לדף הבית
            </Link>
          </div>
        </div>
      </Gate>
    </FlPage>
  )
}
