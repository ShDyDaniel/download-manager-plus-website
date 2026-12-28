import { useEffect, useRef } from "react";
import { quiet } from "./quiet";

/** What people say in front of a camera, as single words. */
const WORDS = [
  ...new Set(
    "אז איך הכול התחיל עם מצלמה קטנה שקיבלתי ליום ההולדת ומה צילמת איתה את כל מה שזז בעיקר אחותי היא הסכימה לא תמיד מתי הבנת שזה מקצוע כשהתקשרו מהפקה ושאלו כמה אני לוקח ענית שאחזור אליהם וחזרת אחרי חמש דקות נראה יום צילום קמים לפני כולם ומחפשים אור קורה בעריכה שם מגלים הסרט בשנה הראשונה עבדתי בלילות למדתי לבד היה רגע שבו רצית להפסיק כן ואז הגיע הפרויקט הבא וככה המשכנו".split(" "),
  ),
];
export const ROWS = 63, GAP = 23, SIZE = 18;
const BETWEEN = 9, VARIANTS = 24;
/** How far a number flickers before it becomes a word, and the word then glows. */
const FLICKER = 46, GLOW = 120;
export const GREY = "#85858e", LIT = "#e8a15d";

interface Token {
  word: number;
  /** Digits in its number: about as wide as the word, so the stream stays close. */
  digits: number;
  num: number;
  at: number;
  /** Where on its way the number becomes a word. */
  turns: number;
}
interface Pic {
  x: number;
  w: number;
}

/** The same picture every time: nothing here is really being heard. */
export function random(seed: number) {
  return () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
}

export const zoomOf = (w: number, h: number) => Math.round(Math.min(1.5, Math.max(0.9, Math.hypot(w, h) / 1370)) * 10) / 10;
export const strength = (row: number) => Math.max(0.42, 0.8 - (Math.abs(row - (ROWS - 1) / 2) / ((ROWS - 1) / 2)) * 0.62);

/** Every word and number once, grey above orange, so a frame only copies pictures. */
function pictures(family: string, scale: number) {
  const el = document.createElement("canvas"), c = el.getContext("2d")!, px = SIZE * scale, tall = Math.ceil(px * 1.5), rnd = random(5);
  const wordFont = `600 ${px}px ${family}`, numFont = `500 ${px * 0.86}px ${family}`;
  const texts: { text: string; word: boolean }[] = WORDS.map((text) => ({ text, word: true }));
  for (let d = 2; d <= 8; d++)
    for (let v = 0; v < VARIANTS; v++) {
      const s = Array.from({ length: d }, () => Math.floor(rnd() * 10)).join("");
      texts.push({ text: d < 3 ? s : v % 3 ? `0.${s.slice(0, d - 1)}` : `${s.slice(0, 2)}.${s.slice(2)}`, word: false });
    }
  const rows: number[] = [0], at: { x: number; row: number; w: number }[] = [];
  for (const t of texts) {
    c.font = t.word ? wordFont : numFont;
    const w = Math.ceil(c.measureText(t.text).width) + 4;
    if (rows[rows.length - 1] + w > 4000) rows.push(0);
    at.push({ x: rows[rows.length - 1], row: rows.length - 1, w });
    rows[rows.length - 1] += w;
  }
  el.width = 4000;
  el.height = rows.length * tall * 2;
  c.textBaseline = "middle";
  c.textAlign = "center";
  texts.forEach((t, i) => {
    c.font = t.word ? wordFont : numFont;
    c.direction = t.word ? "rtl" : "ltr";
    [GREY, LIT].forEach((ink, k) => {
      c.fillStyle = ink;
      c.fillText(t.text, at[i].x + at[i].w / 2, (at[i].row * 2 + k + 0.5) * tall);
    });
  });
  return { el, tall, word: (i: number) => at[i], num: (digits: number, v: number) => at[WORDS.length + (digits - 2) * VARIANTS + (v % VARIANTS)] };
}

function lay(pics: ReturnType<typeof pictures>, scale: number) {
  const rnd = random(7);
  let w = 0;
  return Array.from({ length: ROWS }, (_, r) => {
    const tokens: Token[] = [];
    let at = 0;
    while (at < 2100) {
      const word = (w += 1 + (r % 5)) % WORDS.length, wide = (p: Pic) => p.w / scale;
      let digits = 2;
      while (digits < 8 && wide(pics.num(digits + 1, 0)) <= wide(pics.word(word)) + 5) digits++;
      const slot = Math.max(wide(pics.word(word)), wide(pics.num(digits, 0))) + BETWEEN;
      tokens.push({ word, digits, num: Math.floor(rnd() * VARIANTS), at: at + slot / 2, turns: (rnd() + rnd() - 1) * 620 });
      at += slot;
    }
    return { tokens, long: at, speed: 16 + rnd() * 20, from: rnd() * at, strong: strength(r) };
  });
}

/** The model at work: numbers pour in at the top right, and leave as words at the
 *  bottom left. */
export function Stream({ bare }: { bare?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily;
    const still = quiet();
    let w = 0, h = 0, zoom = 1, frame = 0, last = 0, made = 0;
    let pics: ReturnType<typeof pictures>, rows: ReturnType<typeof lay>;
    const draw = (sec: number) => {
      if (!w || !h) return;
      const angle = -Math.atan2(h, w), half = Math.hypot(w, h) / 2 / zoom + 90, d = devicePixelRatio;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, el.width, el.height);
      c.translate((w * d) / 2, (h * d) / 2);
      c.rotate(angle);
      // 1:1 with the pictures: their pixels are the screen's.
      const put = (p: { x: number; row: number; w: number }, lit: number, x: number, y: number, alpha: number) => {
        c.globalAlpha = alpha;
        c.drawImage(pics.el, p.x, (p.row * 2 + lit) * pics.tall, p.w, pics.tall, x * made - p.w / 2, y - pics.tall / 2, p.w, pics.tall);
      };
      const beat = Math.floor(sec * 14), reach = (w * h) / Math.hypot(w, h) / zoom + GAP; // from corner to corner
      rows.forEach((row, r) => {
        const off = (r - (ROWS - 1) / 2) * GAP, y = off * made;
        if (Math.abs(off) > reach) return;
        for (const t of row.tokens)
          for (let x = half - ((row.from + t.at + sec * row.speed) % row.long); x > -half; x -= row.long) {
            const past = t.turns - x; // how far it went since it was understood
            const pic = past > 0 ? pics.word(t.word) : pics.num(t.digits, past > -FLICKER ? t.num + beat : t.num);
            const glow = past > 0 ? Math.max(0, 1 - past / GLOW) : past > -FLICKER ? 0.45 : 0;
            put(pic, 0, x, y, row.strong * (past > 0 ? 0.85 : 0.6) * (1 - glow));
            if (glow) put(pic, 1, x, y, glow * (0.35 + row.strong * 0.8));
          }
      });
    };
    const fit = () => {
      w = el.clientWidth;
      h = el.clientHeight;
      if (!w || !h) return;
      el.width = Math.round(w * devicePixelRatio);
      el.height = Math.round(h * devicePixelRatio);
      // A large window gets larger words, not more of them.
      zoom = zoomOf(w, h);
      if (made !== zoom * devicePixelRatio) {
        made = zoom * devicePixelRatio;
        pics = pictures(family, made);
        rows = lay(pics, made);
      }
      draw(performance.now() / 1000);
    };
    const o = new ResizeObserver(fit);
    o.observe(el);
    const go = (now: number) => {
      frame = requestAnimationFrame(go);
      if (now - last < 30) return; // slow movement needs no more
      last = now;
      draw(now / 1000);
    };
    if (!still) frame = requestAnimationFrame(go);
    return () => {
      cancelAnimationFrame(frame);
      o.disconnect();
    };
  }, []);
  return <canvas ref={ref} className="absolute inset-0 h-full w-full" style={{ maskImage: bare ? EDGES : `${CLEARING}, ${EDGES}`, maskComposite: "intersect" }} />;
}

/** Quiet behind what is written in the middle, and back to full so slowly that no
 *  edge is seen; soft too where the tab begins and ends. */
const ease = (from: number, to: number, floor: number) =>
  Array.from({ length: 13 }, (_, i) => {
    const t = i / 12;
    return `rgb(0 0 0 / ${(floor + (1 - floor) * t * t * (3 - 2 * t)).toFixed(3)}) ${(from + (to - from) * t).toFixed(1)}%`;
  }).join(", ");
export const CLEARING = `radial-gradient(ellipse 660px 440px at 50% calc(50% - 41px), ${ease(22, 100, 0.03)})`;
export const EDGES = "linear-gradient(transparent, rgb(0 0 0 / .35) 45px, #000 130px, #000 calc(100% - 70px), rgb(0 0 0 / .4))";
