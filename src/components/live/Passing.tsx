import { useEffect, useRef } from "react";
import { quiet } from "./quiet";
import { print, random, sound, type Paint } from "./fileArt";
import { page, photo, photos, reel } from "./photos";

/** Which of the two the picture tells about; null is both, each on its own side. */
export type Passing = "compress" | "convert" | null;

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * t * (t * (t * 6 - 15) + 10));
const LABEL = 21, HEAVY = "#a9a9b0", DONE = "#e8a15d";
/** The film in the few colours and large dots of a GIF. */
const gif = (img: HTMLImageElement): Paint => (c, w, h, seed) => {
  const e = document.createElement("canvas"), g = e.getContext("2d")!, k = 54 / h;
  (e.width = Math.ceil(w * k)), (e.height = 54);
  g.scale(k, k);
  reel(img)(g, w, h, seed);
  const all = g.getImageData(0, 0, e.width, 54);
  for (let i = 0; i < all.data.length; i++) if (i % 4 < 3) all.data[i] = Math.round(all.data[i] / 26) * 26;
  g.putImageData(all, 0, 0);
  c.imageSmoothingEnabled = false;
  c.drawImage(e, 0, 0, w, h);
};

/** Painted from a photograph, except for sound. */
type Shown = (img: HTMLImageElement) => Paint;
const wave: Shown = () => sound;
interface Way {
  from: string;
  to: string;
  before: Shown;
  after: Shown;
  /** Its length, in heights of its lane. */
  long: number;
}
const CONVERT: Way[] = [
  { from: "MP4", to: "MP3", before: reel, after: wave, long: 4.8 },
  { from: "PNG", to: "PDF", before: photo, after: page, long: 1.45 },
  { from: "MOV", to: "GIF", before: reel, after: gif, long: 4.8 },
  { from: "WAV", to: "MP3", before: wave, after: wave, long: 3.6 },
  { from: "HEIC", to: "JPG", before: photo, after: photo, long: 1.5 },
  { from: "MKV", to: "MP4", before: reel, after: reel, long: 6.4 },
  { from: "MOV", to: "WAV", before: reel, after: wave, long: 4.8 },
];
const WEIGHTS = [[1840, 312], [486, 94], [920, 170], [2600, 405], [268, 61], [1210, 228], [745, 118]];
const mb = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} GB` : `${Math.round(v)} MB`);

interface File {
  way: Way | null;
  weight: number[];
  long: number;
  at: number;
  before: HTMLCanvasElement;
  after: HTMLCanvasElement;
  /** What each moment of it weighs, 0..1. */
  heavy: number[];
}

/** Files pass through the middle of the screen from right to left. Over what is written
 *  there they come out lighter with the same picture, and under it in another format. */
export function PassingFiles({ only, look, low = 0, free = 100 }: { only: Passing; look: Passing; low?: number; /** half the height of what is written in the middle */ free?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const now = useRef({ look });
  now.current = { look };
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily;
    const still = quiet();
    let w = 0, h = 0, d = 1, frame = 0, last = 0, sec = 40, tall = 0, pitch = 0, half = 0;
    const lit = { compress: 1, convert: 1 };
    let lanes: { y: number; does: "compress" | "convert"; files: File[]; long: number; speed: number }[] = [], shots: HTMLImageElement[] = [], gone = false;
    const make = (how: Shown, img: HTMLImageElement | undefined, long: number, seed: number, tall: number) => (img || how === wave ? print(how(img!), long, tall, seed, d) : EMPTY);
    const filmTall = () => Math.round(tall * 0.66);
    const EMPTY = document.createElement("canvas");
    const lay = () => {
      // In a narrow window nothing is written between the two, and the foot of it is cut on a slant.
      const narrow = w <= 1000, near = narrow ? 8 : free;
      half = (h - (narrow ? 40 : low)) / 2;
      const room = half - near - (narrow ? 4 : low ? 10 : 40), rows = room < 150 ? 1 : Math.round(room / 92);
      pitch = room / rows;
      tall = Math.min(88, pitch - LABEL - 12);
      lanes = [];
      for (let r = 0; r < rows * 2; r++) {
        const up = r < rows, row = up ? r : r - rows, does = only ?? (up ? "compress" : "convert"), files: File[] = [];
        let at = 0, longest = 0;
        // Long enough for its first file to be out of sight before it comes again, and in
        // eights, as the photographs are, so that its end and its beginning differ.
        for (let i = 0; i % 8 || !i || at < w + 200 + longest; i++) {
          const k = r * 3 + i, way = does === "convert" ? CONVERT[k % CONVERT.length] : null;
          const size = way ? tall : filmTall(), long = Math.round(size * (way?.long ?? [4.8, 6.4, 3.2, 4.8, 8, 3.2][(k * 5) % 6])), seed = k + r * 5 + 1, rnd = random(seed * 53);
          // Every other photograph, so that a row and the one beside it never show the same.
          const img = shots[((i * 3 + (r >> 1) * 4) % 8) * 2 + (r % 2)];
          longest = Math.max(longest, long);
          let beat = 0;
          const heavy = Array.from({ length: Math.floor(long / 3) }, (_, n) => ((beat = n % 13 ? beat * 0.985 : 0.45 + rnd() * 0.4), n % 13 ? beat * (0.35 + rnd() * 0.65) : 1));
          files.push({ way, weight: WEIGHTS[k % WEIGHTS.length], long, at, before: make(way?.before ?? reel, img, long, seed, size), after: way ? make(way.after, img, long, seed, size) : EMPTY, heavy });
          at += long + 14;
        }
        const y = up ? half - near - pitch * (rows - row - 1) - tall - LABEL - 12 : half + near + pitch * row + 6;
        lanes.push({ y, does, files, long: at, speed: [25, 34, 29, 38, 27, 32][r % 6] });
      }
    };
    const draw = (ms: number) => {
      if (!w || !h || !el.clientWidth) return;
      const dt = Math.min(0.1, (ms - last) / 1000), mid = w / 2;
      last = ms;
      sec += dt;
      for (const k of ["compress", "convert"] as const) lit[k] += ((now.current.look && now.current.look !== k ? 0.25 : 1) - lit[k]) * (still ? 1 : 0.12);
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      c.font = `600 13px ${family}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.direction = "ltr";
      const thin = (x: number) => 1 - 0.82 * smooth((mid + 40 - x) / 80);
      for (const lane of lanes)
        for (const f of lane.files) {
          const x = w + 200 - ((((sec * lane.speed - f.at) % lane.long) + lane.long) % lane.long);
          if (x > w || x + f.long < 0) continue;
          c.globalAlpha = lit[lane.does];
          const center = x + f.long / 2, passed = smooth((mid + 60 - center) / 120);
          let under = lane.y + tall, text: string;
          if (f.way) {
            const cut = Math.max(0, Math.min(f.long, mid - x)); // as much of it as passed
            if (cut > 0) c.drawImage(f.after, 0, 0, cut * d, f.after.height, x, lane.y, cut, tall);
            if (cut < f.long) c.drawImage(f.before, cut * d, 0, (f.long - cut) * d, f.before.height, x + cut, lane.y, f.long - cut, tall);
            text = passed > 0.5 ? f.way.to : f.way.from;
          } else {
            const film = filmTall(), most = tall - film - 3;
            c.drawImage(f.before, x, lane.y, f.long, film);
            for (const done of [false, true]) {
              c.fillStyle = done ? DONE : "#74747d";
              c.beginPath();
              f.heavy.forEach((v, i) => {
                const at = x + i * 3;
                if (at < mid === done) c.rect(at, lane.y + film + 3, 2, Math.max(1.5, v * most * thin(at)));
              });
              c.fill();
            }
            under = lane.y + film + 3 + most * thin(center);
            text = mb(f.weight[0] + (f.weight[1] - f.weight[0]) * smooth((mid + 110 - center) / 220));
          }
          c.fillStyle = passed > 0.5 ? DONE : HEAVY;
          c.fillText(text, center, under + 12);
        }
      // Where it happens.
      for (const up of [true, false]) {
        const mine = lanes.filter((l) => l.y < half === up), a = mine[0].y - 16, b = mine[mine.length - 1].y + tall + 16;
        const g = c.createLinearGradient(0, a, 0, b);
        g.addColorStop(0, `${DONE}00`);
        g.addColorStop(0.2, DONE);
        g.addColorStop(0.8, DONE);
        g.addColorStop(1, `${DONE}00`);
        c.globalAlpha = 0.9 * lit[mine[0].does];
        c.fillStyle = g;
        c.fillRect(Math.round(mid) - 1, a, 2, b - a);
      }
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
  }, [only, low, free]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={{ maskImage: "linear-gradient(90deg, rgb(0 0 0 / .15), #000 16%, #000 84%, rgb(0 0 0 / .15))" }} />;
}
