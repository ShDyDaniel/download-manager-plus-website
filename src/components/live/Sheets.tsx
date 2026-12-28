import { useEffect, useRef, type RefObject } from "react";
import { clearing } from "./fileArt";
import { quiet } from "./quiet";

/** Quotes as the app writes them. Names and sums are made up. */
const QUOTES: { from: string; to: string; rows: [string, number][] }[] = [
  { from: "סטודיו גליל", to: "צימר בגליל", rows: [["יום צילום", 3500], ["צילומי רחפן", 850], ["עריכה, 3 דקות", 1800], ["תיקון צבע", 650]] },
  { from: "נועה הפקות", to: "חתונה, נועה ואיתי", rows: [["יום צילום, שני צלמים", 6200], ["סרטון תקציר", 2400], ["סרט מלא", 3900]] },
  { from: "קו ראשון", to: "מאפיית הבוקר", rows: [["חצי יום צילום", 2200], ["שלושה סרטונים לרשת", 2700], ["כתוביות", 450]] },
  { from: "סטודיו 12", to: "מכללת אופק", rows: [["הקלטת הרצאה", 1600], ["עריכה, 40 דקות", 2300], ["כתוביות", 900], ["פתיח", 400]] },
  { from: "פריים", to: "להקת צפון", rows: [["יומיים צילום", 7400], ["תאורה", 1900], ["עריכת קליפ", 3800], ["תיקון צבע", 1200]] },
  { from: "דני צילום", to: "מסעדת הנמל", rows: [["צילומי אוכל", 2600], ["עריכה, דקה אחת", 950]] },
];
const nis = (n: number) => `₪${n.toLocaleString("en-US")}`;
const part = (t: number, a: number, b: number) => Math.max(0, Math.min(1, (t - a) / (b - a)));
const LIFE = 34, SEEN = 0.9;

/** Behind the price quotes: sheets go slowly up, and each is written row by row while it
 *  passes, until its sum is there. */
export function Sheets({ clear }: { clear: RefObject<HTMLElement | null> }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!, still = quiet(), font = getComputedStyle(el).fontFamily;
    let w = 0, h = 0, d = 1, frame = 0, last = 0, sec = 400, hide: ((c: CanvasRenderingContext2D) => void) | null = null;
    const sheet = (n: number, x: number, y: number, sw: number, t: number) => {
      const q = QUOTES[n % QUOTES.length], sh = sw * 1.32, u = sw / 200, right = x + sw - 18 * u, left = x + 18 * u;
      c.globalAlpha = SEEN;
      c.fillStyle = "#2b2b2f";
      c.beginPath();
      c.roundRect(x, y, sw, sh, 3 * u);
      c.fill();
      const say = (text: string, at: number, size: number, weight: number, ink: string, end = false, on = 1) => {
        if (on <= 0) return;
        c.globalAlpha = SEEN * on;
        c.font = `${weight} ${size * u}px ${font}`;
        c.fillStyle = ink;
        c.direction = end ? "ltr" : "rtl";
        c.textAlign = end ? "left" : "right";
        c.fillText(text, end ? left : right, y + at * u);
      };
      const line = (at: number, on = 1, ink = "#3f3f45") => {
        c.globalAlpha = SEEN;
        c.fillStyle = ink;
        c.fillRect(right - (right - left) * on, y + at * u, (right - left) * on, Math.max(1, 0.7 * u));
      };
      say(q.from, 36, 17, 700, "#f0f0f2");
      say("הצעת מחיר", 50, 8.5, 400, "#9a9aa2");
      say(q.to, 76, 10.5, 600, "#d8d8dd");
      let sum = 0;
      q.rows.forEach(([name, price], i) => {
        const on = part(t, 0.1 + i * 0.09, 0.15 + i * 0.09);
        if (on > 0) line(90 + i * 24, on);
        say(name, 105 + i * 24, 9.5, 400, "#c4c4ca", false, on);
        say(nis(price), 105 + i * 24, 9.5, 600, "#e4e4e8", true, on);
        sum += price * on;
      });
      if (sum) {
        line(214, part(t, 0.1, 0.2), "#6a6a72");
        say("סה״כ", 236, 11, 600, "#f0f0f2");
        say(nis(Math.round(sum / 50) * 50), 236, 15, 700, "#e8a15d", true);
      }
      c.globalAlpha = 1;
    };
    const draw = (ms: number) => {
      if (!w || !h) return;
      sec += Math.min(0.1, (ms - last) / 1000);
      last = ms;
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      const sw = Math.max(150, Math.min(232, w / 6.6)), gap = sw * 0.14, tall = sw * 1.32 + gap, columns = Math.ceil(w / (sw + gap) / 2);
      const rows = Math.ceil(h / tall) + 1, round = rows * tall, road = round / LIFE / rows;
      for (let k = -columns; k <= columns; k++) {
        const x = w / 2 + k * (sw + gap) - sw / 2, slow = 0.72 + (((k + 9) * 5) % 4) * 0.12;
        for (let r = 0; r < rows; r++) {
          const way = sec * road * slow * 1.9 + r * tall + ((k + 9) % 3) * tall * 0.37, turn = Math.floor(way / round), y = h - (way - turn * round) + tall * 0.12;
          if (y > h || y + tall < 0) continue;
          // Steps that keep a sheet from standing beside itself.
          sheet((((k + 9) * 2 + r + turn) % QUOTES.length + ((k + 9) % 3 === 2 ? 1 : 0)) % QUOTES.length, x, y, sw, (h - y) / h);
        }
      }
      hide?.(c);
    };
    const fit = () => {
      (w = el.clientWidth), (h = el.clientHeight), (d = devicePixelRatio);
      (el.width = Math.round(w * d)), (el.height = Math.round(h * d));
      hide = clear.current && clearing(clear.current, el, 52);
      draw(last);
    };
    const run = (ms: number) => ((frame = requestAnimationFrame(run)), draw(ms));
    const see = new ResizeObserver(fit);
    see.observe(el);
    if (clear.current) see.observe(clear.current);
    if (!still) frame = requestAnimationFrame(run);
    return () => (cancelAnimationFrame(frame), see.disconnect());
  }, [clear]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={{ maskImage: "linear-gradient(rgb(0 0 0 / .35), #000 20%, #000 84%, rgb(0 0 0 / .4))" }} />;
}
