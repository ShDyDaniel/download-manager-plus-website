import { useEffect, useRef, type RefObject } from "react";
import { quiet } from "./quiet";
import { CALM, clearing, effect, print, random, sound, type Paint } from "./fileArt";
import { photo, photos, reel } from "./photos";

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * t * (t * (t * 6 - 15) + 10));
const ORANGE = "#e8a15d", GREY = "#a9a9b0", OF_EACH = 8;

/** The folders of a project, from the right to the left and even on both sides, and names such files arrive with. A
 *  `shot` shows a photograph, a `paint` is drawn. */
const FOLDERS: { name: string; paint?: Paint; shot?: (img: HTMLImageElement) => Paint; ratio: number; names: string[] }[] = [
  { name: "Video", shot: reel, ratio: 3.2, names: ["videoplayback (3).mp4", "DJI_0418.MOV", "C0092.MP4", "final_v2.mov", "clip-1080p.mp4", "IMG_7731.MOV", "download.mp4", "GX010233.MP4", "stock_4k.mov"] },
  { name: "Photos", shot: photo, ratio: 1.55, names: ["IMG_4417.jpg", "DSC_0482.png", "pexels-91827.jpg", "photo (2).webp", "P1010233.jpg", "still-04.png", "unnamed.jpg", "DSC_0519.jpg", "cover.png"] },
  { name: "Sfx", paint: effect, ratio: 1.55, names: ["whoosh-06.wav", "hit_low.wav", "door (1).mp3", "camera-click.wav", "riser_02.wav", "click.wav", "rain-loop.wav", "swish.mp3", "impact.wav"] },
  { name: "Music", paint: sound, ratio: 3.2, names: ["track_07.wav", "song (1).mp3", "ambient-loop.wav", "score_final.wav", "piano_take2.mp3", "beat 92bpm.wav", "download (4).mp3", "theme.aif", "cinematic-rise.wav"] },
];

/** The same files behind the user's own projects: only their lines, each kind by its own. */
const lines = (name: string): Paint => (c, w, h, seed) => {
  const rnd = random(seed * 104729 + 5);
  c.strokeStyle = c.fillStyle = "#fff";
  c.lineWidth = 1.2;
  c.beginPath();
  c.roundRect(0.8, 0.8, w - 1.6, h - 1.6, 4);
  if (name === "Video") {
    // Frames of a strip, and where it plays.
    c.moveTo(w / 2, 1);
    c.lineTo(w / 2, h - 1);
    const r = h * 0.15;
    for (const x of [w / 4, (w * 3) / 4]) {
      c.moveTo(x - r * 0.75, h / 2 - r);
      c.lineTo(x + r, h / 2);
      c.lineTo(x - r * 0.75, h / 2 + r);
      c.closePath();
    }
  } else if (name === "Photos") {
    const a = 0.3 + rnd() * 0.12, b = 0.66 + rnd() * 0.1;
    c.moveTo(1, h * 0.8);
    c.lineTo(w * a, h * 0.42);
    c.lineTo(w * 0.5, h * 0.68);
    c.lineTo(w * b, h * 0.5);
    c.lineTo(w - 1, h * 0.82);
    c.moveTo(w * 0.8 + h * 0.08, h * 0.27);
    c.arc(w * 0.8, h * 0.27, h * 0.08, 0, 7);
  } else {
    let loud = 0.5, to = 0.5;
    for (let x = 7; x < w - 6; x += 5) {
      if (rnd() < 0.2) to = rnd() < 0.22 ? 0.06 : 0.25 + rnd() * 0.75;
      loud += (to - loud) * 0.45;
      const v = Math.max(1, loud * (0.5 + rnd() * 0.5) * h * 0.38);
      c.moveTo(x, h / 2 - v);
      c.lineTo(x, h / 2 + v);
    }
  }
  c.stroke();
};

/** Downloads come down from the top of the screen every which way, straighten out, and
 *  go on in a column of their own kind under the name of its folder. Still and grey
 *  while downloads are not being watched. */
export function Sorting({ on = true, clear, sides = false, calm }: { /** behind projects: only the lines of it */ calm?: boolean; on?: boolean; /** what is written over it, kept clear */ clear: RefObject<HTMLElement | null>; /** two columns on each side of that, and more come out from under it */ sides?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const live = useRef(on);
  live.current = on;
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily;
    const still = quiet();
    let w = 0, h = 0, d = 1, frame = 0, last = 0, went = 900, pace = live.current ? 1 : 0, high = 0, pitch = 0, hole: ((c: CanvasRenderingContext2D) => void) | null = null;
    let lanes: { f: number; x: number; speed: number; files: { pic: HTMLCanvasElement | null; w: number }[] }[] = [], shots: HTMLImageElement[] = [], gone = false;
    const lay = () => {
      const box = clear.current?.getBoundingClientRect(), me = el.getBoundingClientRect();
      const side = box ? box.left - me.left : w / 3;
      const all = FOLDERS.reduce((a, f) => a + f.ratio, 0);
      high = Math.round(Math.min(sides ? 112 : 96, Math.max(44, sides ? (side - 44) / 3.2 : Math.min(h / 8.2, (w * 0.84) / all))));
      pitch = high + 36;
      const lane = (f: number, x: number, long: number, n: number) => ({
        f,
        x,
        speed: [1, 1.18, 0.9, 1.1, 1.05, 0.95][n % 6],
        files: Array.from({ length: OF_EACH }, (_, k) => {
          // Every other photograph, so that a column and the one beside it never show the same.
          const { name, paint, shot } = FOLDERS[f], img = shots[((k * 3 + (n >> 1) * 2) % 8) * 2 + (n % 2)];
          const how = calm ? lines(name) : (paint ?? (img && shot!(img)));
          return { w: long, pic: how ? print(how, long, high, n * 11 + k * 3 + 1, d) : null };
        }),
      });
      if (sides) {
        // Pictures on the right half of the screen and sounds on the left one.
        const long = Math.round(high * 1.6), inner = (side - 2 * long) / 3, step = long + inner, half = Math.max(2, Math.floor((w / 2 - inner / 2) / step));
        lanes = Array.from({ length: half }, (_, n) => n).flatMap((n) => {
          const from = 2 * step + inner / 2, even = (w / 2 - from) / Math.max(1, half - 2);
          const x = n < 2 ? inner + long / 2 + n * step : from + even * (n - 1.5);
          return [lane(n % 2, w - x, long, n), lane(3 - (n % 2), x, long, n + half)];
        });
      } else {
        const gap = (w - all * high) / FOLDERS.length;
        let edge = w - gap / 2;
        lanes = FOLDERS.map((f, i) => lane(i, (edge -= f.ratio * high + (i && gap)) + (f.ratio * high) / 2, Math.round(high * f.ratio), i));
      }
      // What is written stays clear of them, with an edge too soft to be seen.
      hole = clear.current && clearing(clear.current, el, sides ? 22 : 46);
    };
    const draw = (ms: number) => {
      if (!w || !h || !el.clientWidth) return;
      const dt = Math.min(0.1, (ms - last) / 1000);
      last = ms;
      pace += ((live.current ? 1 : 0) - pace) * (still ? 1 : 0.07);
      went += 27 * pace * dt * (calm ? CALM * 1.6 : 1);
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      c.font = `600 13px ${family}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.direction = "ltr";
      const strong = calm ? 0.07 + 0.045 * pace : 0.32 + 0.68 * pace;
      for (const [i, lane] of lanes.entries()) {
        const down = went * lane.speed, first = Math.floor((down - h - pitch) / pitch);
        for (let n = first; n * pitch < down + pitch * 2; n++) {
          const k = ((n % 997) + 997) % 997, rnd = random((k * 16 + i + 1) * 7919);
          rnd(), rnd();
          // Evenly over the width, whatever comes before and after it.
          const over = (k * 0.618034 + i * 0.29) % 1;
          const f = lane.files[k % OF_EACH], y0 = down - n * pitch; // how far down it is
          const order = smooth((y0 - h * 0.02) / (h * 0.5)), loose = 1 - order;
          const x = lane.x + (w * (0.06 + 0.88 * over) - lane.x) * loose, y = y0 + (rnd() - 0.5) * pitch * 1.1 * loose;
          if (!f.pic || y < -pitch * 1.5 || y > h + pitch) continue;
          c.save();
          c.translate(x, y);
          c.rotate((rnd() - 0.5) * 1.15 * loose);
          c.globalAlpha = strong;
          c.drawImage(f.pic, -f.w / 2, -high / 2, f.w, high);
          if (calm) {
            // The moment it finds its place.
            const u = (y0 - h * 0.45) / (h * 0.2), lit = u > 0 && u < 1 ? pace * Math.sin(u * Math.PI) : 0;
            if (lit > 0.01) {
              c.globalAlpha = 0.5 * lit;
              c.strokeStyle = ORANGE;
              c.lineWidth = 1.4;
              c.beginPath();
              c.roundRect(-f.w / 2 + 0.7, -high / 2 + 0.7, f.w - 1.4, high - 1.4, 4);
              c.stroke();
            }
            c.restore();
            continue;
          }
          const turn = Math.max(0, Math.min(1, (order - 0.8) / 0.18)), was = w < 620 || (sides && (k + i) % 2) ? 0 : Math.max(0, 1 - turn * 2.2), is = Math.max(0, turn * 2.2 - 1.2);
          for (const [text, ink, alpha] of [[FOLDERS[lane.f].names[k % OF_EACH], GREY, was], [FOLDERS[lane.f].name, pace > 0.5 ? ORANGE : GREY, is]] as const) {
            if (!alpha) continue;
            c.globalAlpha = strong * alpha;
            c.fillStyle = ink;
            c.fillText(text, 0, high / 2 + 14);
          }
          c.restore();
        }
      }
      hole?.(c);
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
    if (!calm) void photos().then(
      (list) => {
        if (gone) return;
        shots = list;
        if (w && h) lay(), draw(performance.now());
      },
      () => {},
    );
    if (clear.current) o.observe(clear.current);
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
  }, [clear, sides, calm]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={{ maskImage: "linear-gradient(rgb(0 0 0 / .3), #000 22%, #000 82%, rgb(0 0 0 / .25))" }} />;
}
