import { useEffect, useRef } from "react";
import { quiet } from "./quiet";
/** The channels' colours, as in the app. */
const INKS: Record<string, string> = { vocals: "#eba35c", drums: "#e27d83", bass: "#6da7e0", guitar: "#7fbd88", piano: "#d9c069", other: "#9da2b8" };
const stemLook = (s: string) => ({ ink: INKS[s] ?? INKS.other });

const LOOP = 3600;
interface Sound {
  hi: Float32Array;
  rms: Float32Array;
}
interface Part {
  ink: string;
  sound: Sound;
  kids: { ink: string; sound: Sound }[];
}

/** Made-up channels that behave like real ones, the same every time. From the top of
 *  the screen to its bottom; each is made of a few sounds of its own. */
const PARTS: Part[] = (() => {
  let seed = 9;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const make = (fill: (put: (at: number, body: number, rough?: number) => void) => void): Sound => {
    const hi = new Float32Array(LOOP), rms = new Float32Array(LOOP);
    fill((at, body, rough = 0.4) => {
      const i = ((Math.floor(at) % LOOP) + LOOP) % LOOP;
      hi[i] = Math.max(hi[i], body * (1 - rough + rnd() * rough));
      rms[i] = Math.max(rms[i], body * 0.5);
    });
    // Nothing recorded is smooth: slow and quick unevenness, and a few sharp points.
    const uneven = (every: number) => {
      const n = Math.round(LOOP / every), v = Array.from({ length: n }, rnd);
      return (i: number) => {
        const x = (i / LOOP) * n, a = Math.floor(x), t = x - a, k = t * t * (3 - 2 * t);
        return v[a % n] * (1 - k) + v[(a + 1) % n] * k;
      };
    };
    const slow = uneven(46), mid = uneven(9), quick = uneven(3);
    let top = 0.01;
    for (let i = 0; i < LOOP; i++) {
      const body = rms[i] * (0.4 + 0.5 * slow(i) + 0.45 * mid(i)) * (0.7 + 0.5 * quick(i));
      hi[i] = Math.max(body * 1.2, hi[i] * (0.45 + 0.35 * slow(i) + 0.3 * quick(i)) * (0.7 + 0.3 * rnd() + (rnd() > 0.965 ? 0.3 : 0)));
      rms[i] = body * (0.88 + 0.24 * rnd());
      top = Math.max(top, hi[i]);
    }
    for (let i = 0; i < LOOP; i++) (hi[i] /= top), (rms[i] /= top);
    return { hi, rms };
  };
  const voice = (rest: number) =>
    make((put) => {
      for (let x = rnd() * 120; x < LOOP - 120; x += rest * (0.5 + rnd()))
        for (let n = 3 + Math.floor(rnd() * 5); n > 0 && x < LOOP - 90; n--) {
          const long = 16 + rnd() * 46, loud = 0.45 + rnd() * 0.55;
          for (let i = 0; i < long; i++) put(x + i, Math.sin((Math.PI * i) / long) ** 0.55 * loud);
          x += long + 3 + rnd() * 9;
        }
    });
  const beat = (every: number, from: number, long: number, soft = 0) =>
    make((put) => {
      for (let b = from, k = 0; b < LOOP; b += every, k++) for (let i = 0; i < long; i++) put(b + i, (k % 2 ? 1 - soft : 1) * Math.exp(-i / (long * 0.3)), 0.3);
    });
  const notes = (least: number, more: number, fade: number) =>
    make((put) => {
      for (let x = 0; x < LOOP; ) {
        const long = least + rnd() * more, loud = rnd() < 0.12 ? 0 : 0.5 + rnd() * 0.5;
        for (let i = 0; i < long - 3 && x + i < LOOP; i++) put(x + i, loud * Math.min(1, i / 4) * Math.exp(-i / (long * fade)), 0.3);
        x += long;
      }
    });
  const bed = (a: number, b: number) => make((put) => Array.from({ length: LOOP }, (_, i) => put(i, 0.55 + 0.3 * Math.sin((i / LOOP) * Math.PI * 2 * a) * Math.sin((i / LOOP) * Math.PI * 2 * b))));
  const together = (all: Sound[]): Sound => {
    const sum = (key: keyof Sound) => {
      const v = Float32Array.from({ length: LOOP }, (_, i) => Math.sqrt(all.reduce((a, s) => a + s[key][i] ** 2, 0)));
      return v;
    };
    const hi = sum("hi"), rms = sum("rms"), top = hi.reduce((a, v) => Math.max(a, v), 0.01);
    return { hi: hi.map((v) => v / top), rms: rms.map((v) => v / top) };
  };
  /** The colour itself, then lighter and darker ones of it. */
  const tint = (ink: string, k: number) => {
    const by = [0, 0.3, -0.22][k % 3], v = [1, 3, 5].map((i) => parseInt(ink.slice(i, i + 2), 16));
    return `rgb(${v.map((c) => Math.round(by > 0 ? c + (255 - c) * by : c * (1 + by))).join(" ")})`;
  };
  const part = (name: string, ...sounds: Sound[]): Part => {
    const { ink } = stemLook(name);
    return { ink, sound: together(sounds), kids: sounds.map((sound, k) => ({ ink: tint(ink, k), sound })) };
  };
  return [
    part("drums", beat(18, 0, 8, 0.45), beat(144, 72, 26), beat(72, 0, 30, 0.25)),
    part("guitar", notes(26, 40, 0.5), notes(60, 90, 0.9)),
    part("vocals", voice(150), voice(420)),
    part("bass", notes(70, 90, 1.5), notes(140, 60, 1.1)),
    part("piano", notes(20, 34, 0.45), notes(44, 80, 0.7)),
    part("other", bed(7, 3), voice(260), bed(4, 9)),
  ];
})();
const SONG = (() => {
  const of = (key: keyof Sound) => Float32Array.from({ length: LOOP }, (_, i) => Math.sqrt(PARTS.reduce((a, p) => a + p.sound[key][i] ** 2, 0)) / 1.7);
  return { hi: of("hi"), rms: of("rms") };
})();
const KIDS = PARTS.reduce((a, p) => a + p.kids.length, 0);

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * t * (t * (t * 6 - 15) + 10));
const NOTE = ["220 Hz", "−14.2 dB", "62 Hz", "C#4", "0.982", "4.1 kHz", "−9.6 dB", "110 Hz", "A2", "0.941", "880 Hz", "F3", "0.967", "2.6 kHz"];

/** One song comes in at the right and is taken apart into its channels, which pass over
 *  and under what is written in the middle; past it each comes apart again, until they
 *  fill the side of the screen. `room` is what the writing needs above and below the middle. */
export function SplitWaves({ busy, room }: { busy: boolean; room: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const fast = useRef(busy);
  fast.current = busy;
  const clear = useRef(room);
  clear.current = room;
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily;
    const still = quiet();
    let frame = 0, last = 0, went = 900, pace = 26, free = clear.current;
    const draw = (ms: number) => {
      const w = el.clientWidth, h = el.clientHeight, d = devicePixelRatio;
      if (!w || !h) return;
      const dt = Math.min(0.1, (ms - last) / 1000);
      last = ms;
      pace += ((fast.current ? 150 : 26) - pace) * 0.06;
      went += pace * dt;
      free += (clear.current - free) * (still ? 1 : 0.09);
      if (el.width !== Math.round(w * d) || el.height !== Math.round(h * d)) (el.width = Math.round(w * d)), (el.height = Math.round(h * d));
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      // The tool row above is as tall as the room left below: this is the middle of the screen.
      const mid = (h - 82) / 2, tall = mid;
      const from = w - Math.max(120, w * 0.11), to = Math.min(from - 150, w / 2 + 240); // the first coming apart
      // And the second. On a phone it begins later, and goes on to the edge.
      const phone = w < 620, from2 = phone ? Math.min(w * 0.2, to - 8) : w / 2 - 150, to2 = phone ? 0 : Math.max(w * 0.1, w / 2 - 400);
      // Three on each side, the nearest just clear of what is written.
      const far = 0.88 * tall, gap = Math.max(12, (far - free) / 2.46), big = gap * 0.46, near = free + big;
      const lane = [-far, -near - gap, -near, near, near + gap, far];
      const gap2 = (1.84 * tall) / (KIDS - 1), little = gap2 * 0.46;
      const sound = (a: Float32Array, x: number) => a[(((x + went) | 0) % LOOP + LOOP) % LOOP];

      /** One wave along a path, from `a` to `b`, as wide at each place as `size` says. */
      const wave = (s: Sound, a: number, b: number, path: (x: number) => number, size: (x: number) => number, ink: string | CanvasGradient, strong = 1) => {
        if (b <= a) return;
        for (const [key, alpha] of [["hi", 0.32], ["rms", 0.6]] as const) {
          c.beginPath();
          for (let x = a; x <= b; x++) c.lineTo(x, path(x) - sound(s[key], x) * size(x) - Math.min(0.4, size(x) * 0.2));
          for (let x = Math.floor(b - a) + a; x >= a; x--) c.lineTo(x, path(x) + sound(s[key], x) * size(x) + Math.min(0.4, size(x) * 0.2));
          c.globalAlpha = alpha * strong;
          c.fillStyle = ink;
          c.fill();
        }
      };
      const apart = (x: number) => smooth((from - x) / (from - to)), again = (x: number) => smooth((from2 - x) / (from2 - to2));

      wave(SONG, Math.floor(to), w, () => mid, (x) => tall * 0.3 * (1 - apart(x)), "#75757e", 1.2);
      let kid = 0;
      PARTS.forEach((p, i) => {
        const g = c.createLinearGradient(from, 0, to, 0);
        g.addColorStop(0, `${p.ink}00`);
        g.addColorStop(0.4, `${p.ink}cc`);
        g.addColorStop(1, p.ink);
        const path = (x: number) => mid + lane[i] * apart(x);
        wave(p.sound, Math.floor(to2), Math.ceil(from), path, (x) => big * (0.4 + 0.6 * apart(x)) * (1 - again(x)), g);
        for (const k of p.kids) {
          const end = -0.92 * tall + kid++ * gap2;
          const g2 = c.createLinearGradient(from2, 0, to2, 0), clear = k.ink.replace(")", " / 0)");
          g2.addColorStop(0, clear);
          g2.addColorStop(0.45, k.ink);
          wave(k.sound, 0, Math.ceil(from2), (x) => mid + lane[i] + (end - lane[i]) * again(x), (x) => little * (0.3 + 0.7 * again(x)), g2);
        }
      });

      // The reading head, and what it reads.
      const beam = (x: number, y: number, long: number, ink: string, alpha: number) => {
        const g = c.createLinearGradient(0, y - long, 0, y + long);
        g.addColorStop(0, `${ink}00`);
        g.addColorStop(0.5, ink);
        g.addColorStop(1, `${ink}00`);
        c.globalAlpha = alpha;
        c.fillStyle = g;
        c.fillRect(Math.round(x), y - long, 1.5, long * 2);
      };
      beam(from + 6, mid, tall * 0.42, "#e8a15d", 0.75);
      PARTS.forEach((p, i) => beam(from2 + 4, mid + lane[i], big * 1.25, p.ink, 0.7));
      if (tall >= 230) {
        c.font = `500 11px ${family}`;
        c.textBaseline = "middle";
        c.direction = "ltr";
        c.textAlign = "left";
        const every = 460;
        PARTS.forEach((p, i) => {
          const slide = went + i * 157;
          for (let k = Math.floor(slide / every); k < (slide + w) / every; k++) {
            const x = k * every - slide, show = Math.min(1, (to - 20 - x) / 60) * Math.min(1, (x - from2 - 16) / 40);
            if (show <= 0) continue;
            const y = mid + lane[i], up = lane[i] < 0 ? -1 : 1;
            c.fillStyle = p.ink;
            c.globalAlpha = 0.45 * show;
            c.fillRect(x, up < 0 ? y - big - 5 : y, 1, big + 5);
            c.globalAlpha = 0.8 * show;
            c.fillText(NOTE[(((k * 5 + i * 3) % NOTE.length) + NOTE.length) % NOTE.length], x + 5, y + up * big);
          }
        });
      }
      c.globalAlpha = 1;
    };
    const go = (ms: number) => {
      frame = requestAnimationFrame(go);
      if (ms - last >= 30) draw(ms);
    };
    const o = new ResizeObserver(() => draw(performance.now()));
    o.observe(el);
    if (!still) frame = requestAnimationFrame(go);
    return () => {
      cancelAnimationFrame(frame);
      o.disconnect();
    };
  }, []);
  return <canvas ref={ref} aria-hidden className="behind absolute inset-0 -z-10 h-full w-full" />;
}
