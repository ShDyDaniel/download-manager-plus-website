import { useEffect, useRef, type RefObject } from "react";
import { quiet } from "./quiet";
import { clearing, print, random, type Paint } from "./fileArt";
import { photo, photos, reel } from "./photos";

const GREY = "#8b8b93", SYNCED = "#8fc0e4", ORANGE = "#e8a15d", STEP = 3, CYCLE = 8.4;
const part = (t: number, a: number, b: number) => Math.max(0, Math.min(1, (t - a) / (b - a)));
/** Slides, goes a little past, and settles. */
const settle = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : 1 - Math.pow(1 - t, 3) * Math.cos(t * 5.2));

/** The same shot from a second camera, nearer and from its other side. */
const nearer = (img: HTMLImageElement): Paint => (c, w, h) => {
  const n = Math.max(1, Math.round(w / (h * 1.6))), one = w / n;
  for (let i = 0; i < n; i++) {
    c.save();
    c.beginPath();
    c.rect(i * one, 0, one, h);
    c.clip();
    c.translate((i + 1) * one, 0);
    c.scale(-1, 1);
    c.translate(-one * (0.42 + i * 0.03), -h * 0.42);
    c.scale(1.85, 1.85);
    photo(img)(c, one, h, 0);
    c.restore();
    c.fillStyle = "#1f1f22";
    if (i) c.fillRect(i * one - 0.5, 0, 1, h);
  }
};

interface Track {
  /** Where it belongs in the take and how long it is. */
  from: number;
  long: number;
  /** How far from there it came in. */
  off: number;
  film: HTMLCanvasElement | null;
  heard: [HTMLCanvasElement, HTMLCanvasElement];
}
interface Take {
  tracks: Track[];
  /** Its loudest moment, by which it is put together. */
  peak: number;
}

/** Behind the start of the sync tab, all over the screen and all the time: a take of two
 *  cameras and a microphone, the same loud moment marked in each somewhere else, and they
 *  slide until the three marks are one line. Then another take comes in its place. */
export function Together({ clear }: { clear: RefObject<HTMLElement | null> }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const still = quiet();
    let w = 0, h = 0, d = 1, frame = 0, last = performance.now(), sec = 40, gone = false, shots: HTMLImageElement[] = [];
    let long = 0, every = 0, pitch = 0, film = 0, wave = 0, mic = 0, rows = 0, takes: Take[] = [], hide: ((c: CanvasRenderingContext2D) => void) | null = null;

    const make = (img: HTMLImageElement | undefined, seed: number): Take => {
      const rnd = random(seed * 6151 + 11);
      rnd();
      // What was heard there. All three heard the same, each a little differently.
      const n = Math.ceil(long / STEP), loud: number[] = [], peaks = [0.24, 0.47, 0.71].map((p) => Math.round((p + (rnd() - 0.5) * 0.09) * n));
      let to = 0.3, v = 0.3;
      for (let i = 0; i < n; i++) {
        if (rnd() < 0.13) to = rnd() < 0.36 ? 0.07 : 0.22 + rnd() * 0.4;
        v += (to - v) * 0.4;
        const near = Math.min(...peaks.map((p) => (i < p ? (p - i) * 3 : i - p)));
        loud.push(Math.max(v * (0.55 + rnd() * 0.45), Math.exp(-near / 3.2) * (Math.abs(i - peaks[1]) < 14 ? 1 : 0.62)));
      }
      const heard = (from: number, len: number, high: number, gain: number, ink: string) =>
        print((g, _, hh, s) => {
          const own = random(s);
          g.fillStyle = ink;
          for (let x = 0; x < len; x += STEP) {
            const a = Math.max(0.8, loud[Math.min(n - 1, Math.round((from + x) / STEP))] * gain * (0.8 + own() * 0.2) * hh * 0.48);
            g.fillRect(x, hh / 2 - a, STEP - 1, a * 2);
          }
        }, len, high, seed * 31 + from + 7, d);
      // Where each belongs, and into which side of its own room it came, so that it never
      // stands over the take beside it.
      const first = rnd() < 0.5, a = 0.14 + rnd() * 0.07, b = 0.16 + rnd() * 0.1;
      return {
        peak: peaks[1] * STEP,
        tracks: ([first ? [0.03, 0.78, reel, a, 0.8] : [0.2, 0.96, reel, -a, 0.8], first ? [0.16, 0.98, nearer, -b, 0.62] : [0, 0.82, nearer, b, 0.62], [0, 0.96, null, 0, 1]] as [number, number, ((img: HTMLImageElement) => Paint) | null, number, number][]).map(([start, end, how, off, gain]) => {
          const from = Math.round((start * long) / STEP) * STEP, len = Math.round(((end - start) * long) / STEP) * STEP, high = how ? wave : mic;
          return { from, long: len, off: off * long, film: how && img ? print(how(img), len, film, seed, d) : null, heard: [heard(from, len, high, gain, GREY), heard(from, len, high, gain, SYNCED)] };
        }),
      };
    };
    const lay = () => {
      rows = Math.max(2, Math.round(h / 186));
      pitch = h / rows;
      const k = Math.min(1.25, pitch / 214);
      (film = Math.round(46 * k)), (wave = Math.round(22 * k)), (mic = Math.round(34 * k));
      long = Math.round((470 * k) / STEP) * STEP;
      every = long + 64;
      takes = Array.from({ length: 16 }, (_, i) => make(shots[i], i + 1));
      hide = clear.current && clearing(clear.current, el, 46);
    };
    const draw = (ms: number) => {
      if (!w || !h || !el.clientWidth || !takes.length) return;
      sec += Math.min(0.1, (ms - last) / 1000);
      last = ms;
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      const tall = 2 * (film + 2 + wave + 7) + mic;
      for (let r = 0; r < rows; r++) {
        const top = Math.round(pitch * r + (pitch - tall) / 2), down = sec * [9, 12, 8, 11, 10][r % 5] + r * every * 0.41;
        for (let k = Math.floor((down - w - long * 1.4) / every); k * every < down + long; k++) {
          const x = w - (down - k * every);
          if (x > w + long * 0.3 || x < -long * 1.3) continue;
          // Each at its own time, so that somewhere it always happens.
          const turn = sec / CYCLE + ((((k * 0.618034 + r * 0.27) % 1) + 1) % 1), cycle = Math.floor(turn), t = (turn - cycle) * CYCLE;
          // These steps never put one photograph beside or under itself.
          const take = takes[(((k * 3 + r * 11 + cycle * 7) % 16) + 16) % 16];
          const seen = part(t, 0, 0.6) * (1 - part(t, CYCLE - 0.6, CYCLE)), all = part(t, 3.5, 3.9);
          const locks = [settle(part(t, 1.3, 2.5)), settle(part(t, 2.3, 3.5)), 1];
          let y = top;
          const mark = (i: number) => x + take.peak + take.tracks[i].off * (1 - locks[i]) + (STEP - 1) / 2;
          take.tracks.forEach((track, i) => {
            const at = x + track.from + track.off * (1 - locks[i]), high = i < 2 ? wave : mic, from = y;
            if (i < 2) {
              c.globalAlpha = seen * (0.62 + 0.38 * all);
              if (track.film) c.drawImage(track.film, at, y, track.long, film);
              y += film + 2;
            }
            c.globalAlpha = seen;
            c.fillStyle = "#2c2c30";
            c.beginPath();
            c.roundRect(at, y, track.long, high, 3);
            c.fill();
            if (all) {
              c.globalAlpha = seen * all;
              c.fillStyle = "#22384a";
              c.fill();
            }
            c.globalAlpha = seen * (1 - all);
            if (all < 1) c.drawImage(track.heard[0], at, y, track.long, high);
            c.globalAlpha = seen * all;
            if (all) c.drawImage(track.heard[1], at, y, track.long, high);
            y += high + 7;
            // The same moment, wherever this one has it now.
            c.globalAlpha = seen;
            c.fillStyle = ORANGE;
            c.fillRect(mark(i) - 1, from, 2, y - 7 - from);
          });
          if (all) {
            // And once it is in one place, one line, which lights up as they meet.
            const lit = all * (1 - part(t, 4, 5.6));
            c.globalAlpha = seen * all;
            c.fillRect(mark(2) - 1, top - 8, 2, tall + 16);
            const g = c.createLinearGradient(mark(2) - 34, 0, mark(2) + 34, 0);
            g.addColorStop(0, `${ORANGE}00`);
            g.addColorStop(0.5, `${ORANGE}66`);
            g.addColorStop(1, `${ORANGE}00`);
            c.globalAlpha = seen * lit;
            c.fillStyle = g;
            c.fillRect(mark(2) - 34, top - 4, 68, tall + 8);
          }
        }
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
  }, [clear]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={{ maskImage: "linear-gradient(rgb(0 0 0 / .35), #000 18%, #000 86%, rgb(0 0 0 / .4))" }} />;
}
