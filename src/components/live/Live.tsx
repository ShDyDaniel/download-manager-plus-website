import { Suspense, lazy, useEffect, useRef, useState, type RefObject } from "react";
import type { ToolKey } from "../site/tools";

/** These have a version of their own that is only lines; the others are shown faintly. */
const HAS_LINES = new Set<ToolKey>(["downloads", "youtube", "revisions", "deliveries", "timetrack"]);
const Backgrounds = lazy(() => import("./Backgrounds"));

/** A tool's living background. It comes after the page itself, runs only while it is on the
 *  screen, and one goes slowly into the other when the tool changes. */
export function Live({ tool, clear, calm }: { tool: ToolKey; /** what is written over it and stays clean; without it the picture fills the place */ clear?: RefObject<HTMLElement | null>; /** only slow lines of it */ calm?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const none = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(false);
  const [shown, setShown] = useState<ToolKey[]>([tool]);
  useEffect(() => {
    const see = new IntersectionObserver(([e]) => setSeen(e.isIntersecting && !document.hidden), { rootMargin: "80px" });
    see.observe(box.current!);
    return () => see.disconnect();
  }, []);
  useEffect(() => {
    setShown((s) => (s[s.length - 1] === tool ? s : [s[s.length - 1], tool]));
    const t = setTimeout(() => setShown([tool]), 1000);
    return () => clearTimeout(t);
  }, [tool]);
  return (
    <div ref={box} className={calm && !HAS_LINES.has(tool) ? 'live faint' : 'live'} aria-hidden>
      {seen && (
        <Suspense fallback={null}>
          {shown.map((t, i) => (
            <div key={t} data-of={t} className={shown.length > 1 && !i ? "going" : "coming"}>
              <Backgrounds tool={t} clear={clear ?? none} bare={!clear} calm={calm} />
            </div>
          ))}
        </Suspense>
      )}
    </div>
  );
}
