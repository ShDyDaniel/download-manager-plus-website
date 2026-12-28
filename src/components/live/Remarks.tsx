import { useEffect, useRef, type RefObject } from "react";
import { quiet } from "./quiet";
import { clearing, clearingList, random, CALM } from "./fileArt";
import { photoUrl } from "./photos";

const ORANGE = "#e8a15d", GREEN = "#7fbf8f";
/** What a client writes about a picture, and what they draw on it when they do: around
 *  something (`ring`) or towards it (`arrow`), as parts of its width and height. */
interface Said {
  text: string;
  mark?: "ring" | "arrow";
  x?: number;
  y?: number;
  /** The ring's half height, as a part of the picture's. */
  r?: number;
}
/** Photographs, not drawings: Daniel's wish. Their licences are in assets/remarks/SOURCES.md. */
const PHOTOS: { file: string; said: Said[] }[] = [
  { file: "dance", said: [{ text: "להישאר עליהם עוד שנייה", mark: "ring", x: 0.62, y: 0.33, r: 0.24 }, { text: "השקיעה יצאה כתומה מדי" }] },
  { file: "concert", said: [{ text: "אפשר בלי היד בפריים?", mark: "ring", x: 0.44, y: 0.68, r: 0.14 }, { text: "המוזיקה נכנסת פה מאוחר" }] },
  { file: "kitchen", said: [{ text: "להתחיל מהלהבה", mark: "arrow", x: 0.62, y: 0.32 }, { text: "להגביר פה את הסאונד" }] },
  { file: "surf", said: [{ text: "פה להיכנס להילוך איטי", mark: "ring", x: 0.55, y: 0.42, r: 0.26 }, { text: "אפשר להקפיא את הפריים?" }] },
  { file: "rain", said: [{ text: "לטשטש את השלט", mark: "ring", x: 0.655, y: 0.12, r: 0.1 }, { text: "אפשר טיפה יותר בהיר?" }] },
  { file: "road", said: [{ text: "השמיים אפורים מדי", mark: "arrow", x: 0.5, y: 0.24 }, { text: "להאריך את השוט הזה" }] },
  { file: "forestroad", said: [{ text: "להאט את הרחפן בסיבוב", mark: "ring", x: 0.34, y: 0.36, r: 0.13 }, { text: "אפשר לפתוח עם השוט הזה?" }] },
  { file: "river", said: [{ text: "רואים רכב על הגשר", mark: "ring", x: 0.503, y: 0.49, r: 0.12 }, { text: "כאן צריך את שם המקום" }] },
  { file: "coffee", said: [{ text: "להתקרב לקפה", mark: "ring", x: 0.52, y: 0.36, r: 0.2 }, { text: "הצבע כאן חם מדי" }] },
  { file: "espresso", said: [{ text: "לחתוך כשהכוס מלאה", mark: "ring", x: 0.51, y: 0.57, r: 0.14 }, { text: "לקצר פה שנייה" }] },
  { file: "stage", said: [{ text: "כאן צריך שם ותפקיד", mark: "arrow", x: 0.7, y: 0.36 }, { text: "אפשר יותר קרוב?" }] },
  { file: "boxing", said: [{ text: "האגרוף לא יושב על הביט", mark: "ring", x: 0.42, y: 0.14, r: 0.11 }, { text: "יש רעש ברקע" }] },
  { file: "fog", said: [{ text: "כאן להכניס את הלוגו", mark: "arrow", x: 0.42, y: 0.26 }, { text: "להאט את המעבר" }] },
  { file: "set", said: [{ text: "רואים מישהו ברקע", mark: "ring", x: 0.905, y: 0.48, r: 0.22 }, { text: "השוט הזה מעולה" }] },
  { file: "crowd", said: [{ text: "לחתוך על הביט" }, { text: "המוזיקה חזקה מדי כאן" }] },
  { file: "proposal", said: [{ text: "לחכות רגע לפני החיתוך", mark: "ring", x: 0.5, y: 0.38, r: 0.26 }, { text: "פה להעלות את המוזיקה" }] },
];

const LIFE = 15, GAP = 14;
const part = (t: number, from: number, to: number) => Math.max(0, Math.min(1, (t - from) / (to - from)));
const soft = (t: number) => 1 - (1 - t) ** 3;

/** A wall of videos passing by. On one and then on another a client draws and writes,
 *  and a while later it is fixed. */
export function Remarks({ clear, calm }: { clear: RefObject<HTMLElement | null>; /** behind a list: only the lines of it */ calm?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily;
    const still = quiet();
    let w = 0, h = 0, d = 1, frame = 0, last = 0, sec = 300, fw = 0, fh = 0, hide: ((c: CanvasRenderingContext2D) => void) | null = null;

    // The same picture in the size it is shown in, so that a frame only copies it.
    const photos: (HTMLImageElement | null)[] = PHOTOS.map(() => null), pics: (HTMLCanvasElement | null)[] = [];
    const cut = (i: number) => {
      const from = photos[i];
      if (!from || !fw) return;
      const e = document.createElement("canvas"), g = e.getContext("2d")!;
      (e.width = Math.round(fw * d)), (e.height = Math.round(fh * d));
      g.imageSmoothingQuality = "high";
      g.beginPath();
      g.roundRect(0, 0, e.width, e.height, 4 * d);
      g.clip();
      g.drawImage(from, 0, 0, e.width, e.height);
      pics[i] = e;
    };
    let left = false;
    PHOTOS.forEach(({ file }, i) => {
      if (calm) return;
      const img = new Image();
      img.src = photoUrl(file);
      void img.decode().then(
        () => {
          if (left) return;
          photos[i] = img;
          cut(i);
          if (still) draw(performance.now());
        },
        () => {},
      );
    });

    /** A line drawn by hand over the frame, `t` of it so far. */
    const drawn = ({ mark, x = 0.5, y = 0.4, r: size = 0.18 }: Said, left: number, top: number, t: number, ink: string, seed: number) => {
      const at = { x: left + fw * x, y: top + fh * y }, r = fh * size, n = 40;
      c.strokeStyle = ink;
      c.lineWidth = 2.6;
      c.lineCap = c.lineJoin = "round";
      c.beginPath();
      if (mark === "ring")
        for (let i = 0; i <= n * t; i++) {
          const a = -2 + (i / n) * 6.9, grow = 1 + 0.09 * Math.sin(a * 1.7 + seed) + i * 0.0022;
          c.lineTo(at.x + Math.cos(a) * r * 1.25 * grow, at.y + Math.sin(a) * r * grow);
        }
      else {
        // Its head is at the place itself.
        const long = fh * 0.42, line = Math.min(1, t / 0.7), tip = part(t, 0.7, 1), tx = at.x, ty = at.y;
        for (let i = 0; i <= n * line; i++) {
          const k = i / n;
          c.lineTo(tx - long * 1.24 * (1 - k), ty + long * 0.7 * (1 - k) - Math.sin(k * 3.1) * long * 0.16);
        }
        if (tip) {
          c.moveTo(tx - 15 * tip, ty + 1 * tip);
          c.lineTo(tx, ty);
          c.lineTo(tx - 6 * tip, ty + 14 * tip);
        }
      }
      c.stroke();
    };

    const draw = (ms: number) => {
      if (!w || !h || !el.clientWidth) return;
      sec += Math.min(0.1, (ms - last) / 1000) * (calm ? CALM : 1);
      last = ms;
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      c.textBaseline = "middle";
      const step = fw + GAP, rows = Math.ceil(h / (fh + GAP)) + 1, top = (h - rows * (fh + GAP) + GAP) / 2;
      const over: (() => void)[] = [];
      for (let r = 0; r < rows; r++) {
        const y = top + r * (fh + GAP), moved = sec * [11, 15, 9, 13, 10][r % 5] + r * step * 0.41, first = Math.floor((moved - w) / step) - 1;
        for (let k = first; k * step < moved + step; k++) {
          const x = moved - k * step - fw;
          if (x > w || x + fw < 0) continue;
          const id = (((k * 7 + r * 31) % 9973) + 9973) % 9973, rnd = random(id + 77);
          rnd();
          const turn = sec / LIFE + rnd(), cycle = Math.floor(turn), t = (turn - cycle) * LIFE, pick = random((id + cycle * 13) * 97 + 5);
          pick();
          const half = PHOTOS.length / 2;
          // Half of the photographs for every other row: none is beside itself.
          const photo = ((((k * 3 + (r >> 1) * 4) % half) + half) % half) * 2 + (r % 2), speaks = pick() < 0.62, note = PHOTOS[photo].said[pick() < 0.65 ? 0 : 1], { text, mark } = note;
          const life = speaks ? soft(part(t, 1, 1.5)) * (1 - part(t, 13.4, 14.2)) : 0, done = part(t, 9.2, 9.7);
          const ink = done > 0.5 ? GREEN : ORANGE;
          if (calm) {
            c.globalAlpha = 0.085 + 0.05 * life;
            c.strokeStyle = "#fff";
            c.lineWidth = 1.2;
            c.beginPath();
            c.roundRect(x, y, fw, fh, 6);
            c.stroke();
            if (!life) continue;
            // A note without words: its tick box and a line.
            const bx = x + fw - 24, by = y + fh - 24, long = fw * (0.3 + (id % 5) * 0.07) * part(t, 2.2, 3.6);
            c.globalAlpha = 0.4 * life;
            c.strokeStyle = ink;
            c.beginPath();
            c.roundRect(bx, by, 12, 12, 3);
            c.moveTo(bx - 9, by + 6);
            c.lineTo(bx - 9 - long, by + 6);
            if (done > 0.5) c.moveTo(bx + 3, by + 6.3), c.lineTo(bx + 5.2, by + 8.6), c.lineTo(bx + 9.3, by + 3.8);
            c.stroke();
            c.globalAlpha = 0.42 * life;
            if (mark) drawn(note, x, y, soft(part(t, 1.2, 3)), ink, id + cycle + 1);
            continue;
          }
          c.globalAlpha = 0.5 + 0.5 * life;
          const pic = pics[photo];
          if (!pic) continue;
          c.drawImage(pic, x, y, fw, fh);
          if (!life) continue;
          over.push(() => {
            c.globalAlpha = life * (1 - done * 0.75);
            if (mark) drawn(note, x, y, soft(part(t, 1.2, 2.4)), ink, id + cycle + 1);
            // The note itself, written as one watches.
            c.globalAlpha = life;
            c.font = `500 13px ${family}`;
            c.direction = "rtl";
            const full = c.measureText(text).width, wide = Math.min(fw - 12, full + 62), high = 30, bx = x + fw - wide - 6, by = y + fh - high - 6;
            c.fillStyle = "#232326f2";
            c.beginPath();
            c.roundRect(bx, by, wide, high, 6);
            c.fill();
            c.textAlign = "right";
            c.fillStyle = done > 0.5 ? "#a9a9b0" : "#f1f1f3";
            c.fillText(text.slice(0, Math.ceil(text.length * part(t, mark ? 2.3 : 1.4, mark ? 3.9 : 3))), bx + wide - 34, by + high / 2 + 1);
            // Its tick box, as in the list of notes.
            c.beginPath();
            c.roundRect(bx + wide - 25, by + 8, 14, 14, 3.5);
            c.fillStyle = done ? "#4f7a5c" : "#1a1a1c";
            c.fill();
            c.lineWidth = 1;
            c.strokeStyle = done ? "#4f7a5c" : "#6a6a72";
            c.stroke();
            if (done) {
              c.beginPath();
              c.moveTo(bx + wide - 21.6, by + 15.2);
              c.lineTo(bx + wide - 19, by + 17.8);
              if (done > 0.5) c.lineTo(bx + wide - 14.4, by + 12.4);
              c.strokeStyle = "#fff";
              c.lineWidth = 1.7;
              c.stroke();
            }
          });
        }
      }
      over.forEach((f) => f());
      hide?.(c);
      c.globalAlpha = 1;
    };
    const o = new ResizeObserver(() => {
      if (!el.clientWidth || !el.clientHeight) return;
      (w = el.clientWidth), (h = el.clientHeight), (d = devicePixelRatio);
      (el.width = Math.round(w * d)), (el.height = Math.round(h * d));
      fw = Math.round(Math.min(330, Math.max(210, w / 5.2)));
      fh = Math.round((fw * 9) / 16);
      PHOTOS.forEach((_, i) => cut(i));
      hide = clear.current && (calm ? clearingList(clear.current, el, 26) : clearing(clear.current, el, 34));
      draw(performance.now());
    });
    o.observe(el);
    if (clear.current) o.observe(clear.current);
    const go = (ms: number) => {
      frame = requestAnimationFrame(go);
      if (ms - last >= 30) draw(ms);
    };
    if (!still) frame = requestAnimationFrame(go);
    return () => {
      left = true;
      cancelAnimationFrame(frame);
      o.disconnect();
    };
  }, [clear, calm]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={{ maskImage: calm ? "linear-gradient(transparent, #000 70px)" : "linear-gradient(rgb(0 0 0 / .35), #000 20%, #000 84%, rgb(0 0 0 / .35))" }} />;
}
