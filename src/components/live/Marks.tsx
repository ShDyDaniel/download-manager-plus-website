import { useEffect, useRef } from "react";
import { quiet } from "./quiet";

/** The mark as the app draws behind work: only the outside of its lines. In its own 1024 units. */
const FILM = (() => {
  const p = new Path2D();
  p.roundRect(51, 130, 922, 765, 69);
  p.roundRect(102, 286, 820, 452, 41);
  for (const y of [169, 777]) for (let i = 0; i < 5; i++) p.roundRect(116 + 175 * i, y, 92, 78, 24);
  for (const x of [234, 415, 597]) {
    p.moveTo(x + 46, 512);
    p.arc(x, 512, 46, 0, 7);
  }
  for (const [a, b] of [[280, 369], [461, 551], [643, 701]]) {
    p.moveTo(a, 512);
    p.lineTo(b, 512);
  }
  p.moveTo(701, 430);
  p.lineTo(851, 512);
  p.lineTo(701, 594);
  p.closePath();
  return p;
})();
const WIDE = 52, STEP = 92, ROW = 66, TILT = -0.44, PACE = 11;
/** One in nineteen is lit, far from the next one. */
const lit = (row: number, n: number) => (((n * 3 + row * 7) % 19) + 19) % 19 === 0;

/** Behind the prices: the mark, small and many, going slowly on a slant from the top right
 *  corner to the bottom left one. */
export function Marks() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!, still = quiet();
    let w = 0, h = 0, d = 1, frame = 0, last = 0, way = 0, looks: HTMLCanvasElement[] = [];
    /** One of them, already on its slant. */
    const look = (ink: string) => {
      const e = document.createElement("canvas"), g = e.getContext("2d")!, k = WIDE / 1024;
      e.width = e.height = Math.ceil(WIDE * 1.3 * d);
      g.translate(e.width / 2, e.height / 2);
      g.rotate(TILT);
      g.scale(k * d, k * d);
      g.translate(-512, -512);
      g.strokeStyle = ink;
      g.lineWidth = 1 / k;
      g.lineJoin = "round";
      g.stroke(FILM);
      return e;
    };
    const draw = (ms: number) => {
      if (!w || !h) return;
      way += Math.min(0.1, (ms - last) / 1000) * PACE;
      last = ms;
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      const cos = Math.cos(TILT), sin = Math.sin(TILT), far = Math.hypot(w, h) / 2 + WIDE, size = WIDE * 1.3, rows = Math.ceil(far / ROW);
      for (let r = -rows; r <= rows; r++) {
        // Along the slant they go to the left, which is down.
        const off = way + (r % 2 ? STEP / 2 : 0), from = Math.floor((off - far) / STEP), to = Math.ceil((off + far) / STEP);
        for (let n = from; n <= to; n++) {
          const a = n * STEP - off, b = r * ROW, x = w / 2 + a * cos - b * sin, y = h / 2 + a * sin + b * cos;
          if (x < -size || y < -size || x > w + size || y > h + size) continue;
          c.drawImage(looks[lit(r, n) ? 1 : 0], x - size / 2, y - size / 2, size, size);
        }
      }
    };
    const see = new ResizeObserver(() => {
      if (!el.clientWidth || !el.clientHeight) return;
      (w = el.clientWidth), (h = el.clientHeight), (d = devicePixelRatio);
      (el.width = Math.round(w * d)), (el.height = Math.round(h * d));
      looks = [look("#4a4a51"), look("#b98350")];
      draw(performance.now());
    });
    see.observe(el);
    const go = (ms: number) => {
      frame = requestAnimationFrame(go);
      if (ms - last >= 24) draw(ms);
    };
    if (!still) frame = requestAnimationFrame(go);
    return () => (cancelAnimationFrame(frame), see.disconnect());
  }, []);
  return <canvas ref={ref} aria-hidden />;
}
