import { useEffect, useReducer, useRef } from "react";
import { cn } from "@/lib/cn";

/** What a leaf passes on its way: the next one, or a few of those between when it is far. */
function way(from: string, to: string): string[] {
  const a = Number(from), b = Number(to);
  if (from === to) return [];
  if (Number.isNaN(a) || Number.isNaN(b) || (b - a + 60) % 60 === 1) return [to];
  const far = (b - a + 60) % 60 || 60, n = Math.min(6, far);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? to : String(Math.round(a + (far * (i + 1)) / n) % 60).padStart(to.length, "0")));
}

/** One card of a flip clock, for two digits. It never jumps: it turns, leaf after leaf. */
export function Flip({ value, className, late = 0 }: { value: string; className?: string; /** starts so many ms after the others */ late?: number }) {
  const [, draw] = useReducer((n: number) => n + 1, 0);
  const at = useRef({ from: value, to: value, left: [] as string[], turn: 0, ms: 460 });
  const s = at.current;
  const next = () => {
    if (!s.left.length) return (s.from = s.to), draw();
    s.from = s.to;
    s.to = s.left.shift()!;
    s.turn++;
    s.ms = s.left.length ? 92 : s.turn > 1 && s.ms < 460 ? 340 : 460;
    draw();
  };
  useEffect(() => {
    const goal = s.left[s.left.length - 1] ?? s.to;
    if (goal === value) return;
    const busy = s.from !== s.to, steps = way(busy ? s.to : goal, value);
    s.left = steps;
    s.ms = steps.length > 1 ? 92 : 460;
    if (busy) return;
    const t = setTimeout(next, late);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const turning = s.from !== s.to, time = { animationDuration: `${s.ms}ms` };
  const half = (text: string, low: boolean, more?: string, last?: boolean) => (
    <span className={cn("leaf", low ? "leaf-low" : "leaf-top", more)} style={more ? time : undefined} onAnimationEnd={last ? next : undefined}>
      <span>{text}</span>
    </span>
  );
  return (
    <span className={cn("flip", className)}>
      {half(s.to, false)}
      {half(s.from, true)}
      {turning && (
        <span key={s.turn} className="contents">
          {half(s.from, false, "leaf-falls")}
          {half(s.to, true, "leaf-lands", true)}
        </span>
      )}
      <i className="flip-pin" />
    </span>
  );
}

/** How long, on a flip clock. Under every card is what it counts, or it would read as an
 *  hour of the day. */
export function FlipClock({ sec, className }: { sec: number; className?: string }) {
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = Math.floor(sec) % 60, two = (n: number) => String(n).padStart(2, "0");
  const card = (value: string, name: string, more?: string, late?: number) => (
    <span className={cn("flip-unit", more)}>
      <Flip value={value} late={late} className={value.length > 2 ? "flip-wide" : undefined} />
      <span dir="rtl" className="flip-name">
        {name}
      </span>
    </span>
  );
  return (
    <span dir="ltr" role="timer" aria-live="off" aria-label={`${h} שעות, ${m} דקות`} className={cn("flipclock", className)}>
      {card(two(h), h === 1 ? "שעה" : "שעות")}
      {card(two(m), m === 1 ? "דקה" : "דקות", undefined, 70)}
      {card(two(s), s === 1 ? "שנייה" : "שניות", "flip-seconds", 140)}
    </span>
  );
}
