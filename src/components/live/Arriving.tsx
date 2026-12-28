import { useEffect, useRef, type RefObject } from "react";
import { quiet } from "./quiet";
import { CALM, clearing, clearingList, print, random } from "./fileArt";
import { photo, photos } from "./photos";
import { cn } from "@/lib/cn";

const ACROSS = 12, DOWN = 7, FLIGHT = 0.16, ORANGE = "#e8a15d";
const part = (t: number, a: number, b: number) => Math.max(0, Math.min(1, (t - a) / (b - a)));

/** When each piece of a picture lands, 0..1: every column piles up from its bottom. */
const orders = new Map<number, number[][]>();
function order(seed: number) {
  let o = orders.get(seed);
  if (!o) {
    const rnd = random(seed * 7919 + 13);
    rnd();
    o = Array.from({ length: ACROSS }, () => {
      const late = rnd() * 0.1, at: number[] = [];
      for (let i = 0; i < DOWN; i++) at.push(late + ((i + 0.35 + rnd() * 0.65) / DOWN) * (0.9 - FLIGHT) + FLIGHT);
      return at;
    });
    orders.set(seed, o);
  }
  return o;
}

/** A picture as much of which arrived as `p` says. `put` draws a part of it, cells wide and
 *  high, `off` heights of the picture above its place; `fly` is on for a piece on its way. */
function build(p: number, seed: number, put: (col: number, row: number, high: number, off: number, alpha: number, fly: boolean) => void) {
  order(seed).forEach((col, x) => {
    let laid = 0;
    while (laid < DOWN && p >= col[laid]) laid++;
    if (laid) put(x, DOWN - laid, laid, 0, 1, false);
    for (let i = laid; i < DOWN; i++) {
      const f = part(p, col[i] - FLIGHT, col[i]);
      if (f > 0) put(x, DOWN - 1 - i, 1, (1 - f * f) * 0.95, Math.min(1, f * 2.4), true);
    }
  });
}

/** Behind the downloads tab: pictures come down piece by piece, each into its own place on
 *  the wall, stay, and go on down. Behind a list only their lines are drawn. */
export function Arriving({ clear, calm }: { clear: RefObject<HTMLElement | null>; calm?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const still = quiet();
    // A picture stays most of its time: of forty on the wall about six move at a moment. The
    // lines behind a list are slowed by CALM, so they have their own times.
    const [LIFE, COME, GO] = calm ? [19, 6.5, 17.4] : [80, 11, 75.4];
    let w = 0, h = 0, d = 1, frame = 0, last = performance.now(), sec = 60, tw = 0, th = 0, gone = false;
    let shots: HTMLImageElement[] = [], pics: HTMLCanvasElement[] = [], hide: ((c: CanvasRenderingContext2D) => void) | null = null;
    const GAP = 16;
    const lay = () => {
      tw = Math.round(Math.min(224, Math.max(150, w / 6.4)) / ACROSS) * ACROSS;
      th = Math.round((tw * 9) / 16 / DOWN) * DOWN;
      if (!calm) pics = shots.map((s, i) => print(photo(s), tw, th, i + 1, d));
      hide = clear.current && (calm ? clearingList(clear.current, el, 26) : clearing(clear.current, el, 52));
    };
    const draw = (ms: number) => {
      if (!w || !h || !el.clientWidth) return;
      sec += Math.min(0.1, (ms - last) / 1000) * (calm ? CALM : 1);
      last = ms;
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      const across = Math.ceil(w / (tw + GAP) / 2) + 1, down = Math.ceil(h / (th + GAP) / 2) + 1, cw = tw / ACROSS, ch = th / DOWN;
      const flying: (() => void)[] = [];
      for (let r = -down; r <= down; r++)
        for (let k = -across; k <= across; k++) {
          const x = Math.round(w / 2 + (k + (r % 2 ? 0 : 0.5)) * (tw + GAP) - tw / 2), y = Math.round(h / 2 + r * (th + GAP) - th / 2);
          if (x > w || x + tw < 0 || y > h || y + th < 0) continue;
          const id = (r + 40) * 67 + k + 40, turn = sec / LIFE + ((id * 0.618034) % 1), cycle = Math.floor(turn), t = (turn - cycle) * LIFE;
          // Half of the photographs for every other row, and steps that never meet while one is
          // a turn ahead of the next: none is beside itself, nor two rows above.
          const half = 8, shot = ((((k * 3 + (r >> 1) * 2 + cycle * 4) % half) + half) % half) * 2 + (((r % 2) + 2) % 2), pic = pics[shot];
          const come = part(t, 0.3, COME), go = part(t, GO, LIFE - 0.2), seed = id % 37;
          if (calm) {
            c.strokeStyle = "#fff";
            c.lineWidth = 1.2;
            c.globalAlpha = 0.085;
            c.beginPath();
            c.roundRect(x, y, tw, th, 5);
            c.stroke();
            if (come >= 1 || !come) continue;
            // How high it is piled, and the pieces on their way.
            c.globalAlpha = 0.15;
            c.beginPath();
            build(come, seed, (col, row, _, __, ___, fly) => {
              if (fly) return;
              c.moveTo(x + col * cw + 1, y + row * ch);
              c.lineTo(x + (col + 1) * cw - 1, y + row * ch);
            });
            c.stroke();
            c.strokeStyle = ORANGE;
            build(come, seed, (col, row, _, off, alpha, fly) => {
              if (!fly) return;
              c.globalAlpha = 0.42 * alpha;
              c.strokeRect(x + col * cw + 2, y + row * ch - off * th + 2, cw - 4, ch - 4);
            });
            continue;
          }
          c.globalAlpha = 1;
          c.fillStyle = "#29292c";
          c.beginPath();
          c.roundRect(x, y, tw, th, 4);
          c.fill();
          if (!pic) continue;
          const px = pic.width / ACROSS, py = pic.height / DOWN;
          if (go > 0) {
            // It leaves the way it came, on down.
            order(seed).forEach((col, cx) => {
              for (let i = 0; i < DOWN; i++) {
                const f = part(go, col[i] * 0.72 - 0.08, col[i] * 0.72 + 0.24);
                if (f >= 1) continue;
                const paint = () => {
                  c.globalAlpha = 1 - f;
                  c.drawImage(pic, cx * px, (DOWN - 1 - i) * py, px, py, x + cx * cw, y + (DOWN - 1 - i) * ch + f * f * th * 0.9, cw, ch);
                };
                if (f) flying.push(paint);
                else paint();
              }
            });
            continue;
          }
          if (come >= 1) {
            c.drawImage(pic, x, y, tw, th);
          } else {
            build(come, seed, (col, row, high, off, alpha, fly) => {
              const paint = () => {
                c.globalAlpha = alpha;
                c.drawImage(pic, col * px, row * py, px, high * py, x + col * cw, y + row * ch - off * th, cw, high * ch);
              };
              if (fly) flying.push(paint);
              else paint();
            });
          }
          const line = 1 - part(t, COME + 0.2, COME + 0.9);
          if (line > 0) {
            c.globalAlpha = line;
            c.fillStyle = ORANGE;
            c.fillRect(x + tw * (1 - come), y + th + 5, tw * come, 2);
          }
        }
      for (const f of flying) f();
      hide?.(c);
      c.globalAlpha = 1;
    };
    const o = new ResizeObserver(() => {
      if (!el.clientWidth || !el.clientHeight) return;
      (w = el.clientWidth), (h = el.clientHeight), (d = devicePixelRatio);
      (el.width = Math.round(w * d)), (el.height = Math.round(h * d));
      lay();
      draw(performance.now());
    });
    o.observe(el);
    if (clear.current) o.observe(clear.current);
    if (!calm)
      void photos().then(
        (list) => {
          if (gone) return;
          shots = list;
          if (w && h) lay(), draw(performance.now());
        },
        () => {},
      );
    const go = (ms: number) => {
      frame = requestAnimationFrame(go);
      if (ms - last >= 30) draw(ms);
    };
    if (!still) frame = requestAnimationFrame(go);
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
      o.disconnect();
    };
  }, [clear, calm]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={{ maskImage: calm ? "linear-gradient(transparent, #000 70px)" : "linear-gradient(rgb(0 0 0 / .35), #000 20%, #000 84%, rgb(0 0 0 / .35))" }} />;
}

/** The picture of one download, as much of it as already arrived (0..100). */
export function Arrived({ src, percent, seed, className }: { src?: string; percent: number; seed: number; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const goal = useRef(percent);
  goal.current = percent;
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    let frame = 0, shown = goal.current, was = -1, img: HTMLImageElement | null = null, gone = false;
    const still = quiet();
    if (src) {
      const i = new Image();
      i.onload = () => !gone && ((img = i), (was = -1));
      i.src = src;
    }
    const go = () => {
      frame = requestAnimationFrame(go);
      shown += (goal.current - shown) * (still ? 1 : 0.06);
      if (Math.abs(shown - was) < 0.02 || !el.clientWidth) return;
      was = shown;
      const d = devicePixelRatio, w = (el.width = Math.round(el.clientWidth * d)), h = (el.height = Math.round(el.clientHeight * d)), cw = w / ACROSS, ch = h / DOWN;
      const k = img ? Math.max(w / img.width, h / img.height) : 1, ix = img ? (w - img.width * k) / 2 : 0, iy = img ? (h - img.height * k) / 2 : 0;
      c.fillStyle = "#3b3b41";
      build(shown / 100, seed, (col, row, high, off, alpha) => {
        const x = Math.round(col * cw), y = Math.round(row * ch - off * h), r = Math.round((col + 1) * cw), b = y + Math.round(high * ch) + 1;
        c.globalAlpha = alpha;
        if (img) c.drawImage(img, (x - ix) / k, (Math.round(row * ch) - iy) / k, (r - x) / k, (b - y) / k, x, y, r - x, b - y);
        else c.fillRect(x, y, r - x, b - y);
      });
    };
    frame = requestAnimationFrame(go);
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
    };
  }, [src, seed]);
  return <canvas ref={ref} aria-hidden className={cn("absolute inset-0 h-full w-full", className)} />;
}
