import { useEffect, useRef, type RefObject } from "react";
import { quiet } from "./quiet";
import { clearing, random } from "./fileArt";

interface Cell {
  x: number;
  y: number;
  w: number;
  h: number;
  row: number;
  /** Seconds between one leaf and the next, and when it started. */
  every: number;
  off: number;
  /** How many leaves it has: sixty, or twenty four. */
  of: number;
  lit: boolean;
}

/** A wall of flip clocks, each at its own time, turning now here and now there. */
export function FlipWall({ clear, calm }: { clear: RefObject<HTMLElement | null>; /** behind work: only the lines of it */ calm?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily, still = quiet();
    let w = 0, h = 0, d = 1, frame = 0, last = performance.now(), sec = 500, cells: Cell[] = [], hide: ((c: CanvasRenderingContext2D) => void) | null = null;
    const faces = new Map<string, HTMLCanvasElement>();
    /** One leaf with its number, whole; it is cut in two when it is drawn. */
    const face = (n: number, x: Cell) => {
      const key = `${n},${Math.round(x.h)},${x.lit}`, had = faces.get(key);
      if (had) return had;
      const e = document.createElement("canvas"), g = e.getContext("2d")!;
      (e.width = Math.round(x.w * d)), (e.height = Math.round(x.h * d));
      g.scale(d, d);
      g.beginPath();
      g.roundRect(0.5, 0.5, x.w - 1, x.h - 1, x.h * 0.1);
      if (calm) {
        g.strokeStyle = "#5a5a62";
        g.lineWidth = 1;
        g.stroke();
      } else {
        const p = g.createLinearGradient(0, 0, 0, x.h);
        p.addColorStop(0, x.lit ? "#4b3d2f" : "#38383d");
        p.addColorStop(0.5, x.lit ? "#3d3228" : "#2d2d31");
        p.addColorStop(0.5, x.lit ? "#352b23" : "#28282b");
        p.addColorStop(1, x.lit ? "#3f3329" : "#303034");
        g.fillStyle = p;
        g.fill();
      }
      g.font = `700 ${x.h * 0.74}px ${family}`;
      g.textAlign = "center";
      g.textBaseline = "alphabetic";
      const text = String(n).padStart(2, "0"), y = x.h * 0.5 + x.h * 0.74 * 0.355;
      if (calm) {
        // Only the outside of the line: where the strokes of a digit cross, it has more.
        g.lineWidth = 2;
        g.strokeText(text, x.w / 2, y);
        g.globalCompositeOperation = "destination-out";
        g.fillStyle = "#000";
        g.fillText(text, x.w / 2, y);
      } else {
        g.fillStyle = x.lit ? "#f0b57a" : "#c6c6cd";
        g.fillText(text, x.w / 2, y);
      }
      faces.set(key, e);
      return e;
    };
    const lay = () => {
      faces.clear();
      cells = [];
      const rnd = random(4211), highs = [92, 132, 74, 112, 84, 124, 78, 104];
      let y = -26;
      for (let row = 0; y < h; row++) {
        const high = highs[row % highs.length], wide = high * 1.16, gap = high * 0.07, room = high * 0.3;
        // Clocks beside clocks: hours, minutes, seconds, and then room for the next one.
        let x = -rnd() * wide * 2.4;
        while (x < w) {
          const lit = rnd() < 0.13, off = rnd() * 3600;
          for (const [i, of] of [24, 60, 60].entries()) {
            cells.push({ x, y, w: wide, h: high, row, every: [9.5, 4.2, 1][i] * (calm ? 3 : 1), off: off + i * 0.18, of, lit });
            x += wide + gap;
          }
          x += room;
        }
        y += high + 15;
      }
      hide = clear.current && clearing(clear.current, el, calm ? 40 : 66);
    };
    const draw = (ms: number) => {
      if (!w || !h || !el.clientWidth) return;
      sec += Math.min(0.1, (ms - last) / 1000);
      last = ms;
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      for (const x of cells) {
        if (x.x > w || x.x + x.w < 0) continue;
        const t = (sec + x.off) / x.every, n = Math.floor(t) % x.of, was = (n + x.of - 1) % x.of, p = Math.min(1, ((t - Math.floor(t)) * x.every) / 0.5);
        const now = face(n, x), old = face(was, x), mid = x.h / 2, W = now.width, H = now.height;
        c.globalAlpha = calm ? 0.5 : 1;
        const top = (e: HTMLCanvasElement, k: number) => c.drawImage(e, 0, 0, W, H / 2, x.x, x.y + mid * (1 - k), x.w, mid * k);
        const low = (e: HTMLCanvasElement, k: number) => c.drawImage(e, 0, H / 2, W, H / 2, x.x, x.y + mid, x.w, mid * k);
        if (p >= 1) c.drawImage(now, x.x, x.y, x.w, x.h);
        else {
          // It falls faster and faster, and lands.
          const a = p * p * Math.PI, k = Math.cos(a);
          top(now, 1);
          low(old, 1);
          if (k > 0) top(old, k);
          else low(now, -k);
          if (!calm) {
            c.globalAlpha = 0.42 * Math.sin(a);
            c.fillStyle = "#000";
            if (k > 0) c.fillRect(x.x, x.y + mid * (1 - k), x.w, mid * k);
            else c.fillRect(x.x, x.y + mid, x.w, mid * -k);
          }
        }
        c.globalAlpha = calm ? 0.5 : 1;
        c.fillStyle = calm ? "#5a5a62" : "#17171a";
        c.fillRect(x.x, x.y + mid - (calm ? 0.5 : 1), x.w, calm ? 1 : 2);
      }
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
    const go = (ms: number) => {
      frame = requestAnimationFrame(go);
      if (ms - last >= (calm ? 40 : 24)) draw(ms);
    };
    if (!still) frame = requestAnimationFrame(go);
    return () => {
      cancelAnimationFrame(frame);
      o.disconnect();
    };
  }, [clear, calm]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={{ maskImage: "linear-gradient(rgb(0 0 0 / .4), #000 20%, #000 84%, rgb(0 0 0 / .35))" }} />;
}
