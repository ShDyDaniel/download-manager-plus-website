import { useEffect, useRef, type RefObject } from "react";
import { quiet } from "./quiet";
import { clearing, clearingList, CALM } from "./fileArt";
import { photoUrl } from "./photos";

/** Where the eye should be in each photograph when a standing screen shows part of it. */
const PHOTOS: [string, number][] = [
  ["dance", 0.61], ["surf", 0.53], ["rain", 0.5], ["stage", 0.79], ["kitchen", 0.66], ["fog", 0.6], ["crowd", 0.45], ["coffee", 0.53],
  ["road", 0.62], ["proposal", 0.5], ["concert", 0.45], ["river", 0.5], ["espresso", 0.5], ["set", 0.5], ["forestroad", 0.5], ["boxing", 0.62],
];
type Kind = "phone" | "laptop" | "wide" | "tablet";
/** Width of the whole thing for a height of 1. */
const SHAPE: Record<Kind, number> = { phone: 0.487, laptop: 1.72, wide: 2.05, tablet: 1.42 };
/** How tall it is beside the others. */
const TALL: Record<Kind, number> = { phone: 1, laptop: 0.86, wide: 0.52, tablet: 0.8 };
const ORDER: Kind[] = ["phone", "laptop", "phone", "wide", "tablet", "phone", "laptop", "phone", "tablet"];
const LIFE = 15, GREEN = "#7fbf8f", ORANGE = "#e8a15d";
const part = (t: number, a: number, b: number) => Math.max(0, Math.min(1, (t - a) / (b - a)));

interface Screen {
  pic: HTMLCanvasElement;
  w: number;
  h: number;
  /** The lit part of it. */
  lit: { x: number; y: number; w: number; h: number };
}

/** The other side of a delivery: on the clients' phones and computers the videos are
 *  watched, downloaded, and there. */
export function Watching({ clear, under, calm }: { /** behind a list: only the lines of it */ calm?: boolean; clear: RefObject<HTMLElement | null>; /** the tool row is above it: no edge is seen there */ under?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current!, c = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily;
    const still = quiet();
    let w = 0, h = 0, d = 1, frame = 0, last = 0, sec = 200, gone = false, hide: ((c: CanvasRenderingContext2D) => void) | null = null;
    const photos: (HTMLImageElement | null)[] = PHOTOS.map(() => null);
    const made = new Map<string, Screen>();

    const screen = (kind: Kind, photo: number, high: number): Screen | null => {
      const key = `${kind}-${photo}-${high}`, known = made.get(key), img = photos[photo];
      if (known) return known;
      if (!img) return null;
      const H = Math.round(high * TALL[kind]), W = Math.round(H * SHAPE[kind]), e = document.createElement("canvas"), g = e.getContext("2d")!;
      (e.width = Math.ceil((W + 4) * d)), (e.height = Math.ceil((H + 4) * d));
      g.scale(d, d);
      g.translate(2, 2);
      const box = (x: number, y: number, a: number, b: number, r: number | number[], ink: string, line?: string) => {
        g.beginPath();
        g.roundRect(x, y, a, b, r);
        g.fillStyle = ink;
        g.fill();
        if (line) (g.strokeStyle = line), (g.lineWidth = 1.2), g.stroke();
      };
      let lit = { x: 0, y: 0, w: W, h: H }, round = 0;
      if (kind === "laptop") {
        const lid = W * 0.86, x = (W - lid) / 2, tall = H * 0.93, rim = H * 0.026;
        box(x, 0, lid, tall, H * 0.04, "#0b0b0d", "#4a4a51");
        // The part one types on, seen from the front.
        const base = g.createLinearGradient(0, tall, 0, H);
        base.addColorStop(0, "#6a6a72");
        base.addColorStop(1, "#37373c");
        g.beginPath();
        g.roundRect(0, tall - 1, W, H - tall + 1, [2, 2, H * 0.05, H * 0.05]);
        g.fillStyle = base;
        g.fill();
        box(W * 0.43, tall - 1, W * 0.14, H * 0.02, [0, 0, 4, 4], "#2b2b2f");
        (lit = { x: x + rim, y: rim, w: lid - rim * 2, h: tall - rim * 2 }), (round = 2);
      } else {
        const rim = kind === "tablet" ? H * 0.035 : (kind === "phone" ? W : H) * 0.036, r = kind === "tablet" ? H * 0.06 : (kind === "phone" ? W : H) * 0.16;
        box(0, 0, W, H, r, "#0b0b0d", "#53535b");
        (lit = { x: rim, y: rim, w: W - rim * 2, h: H - rim * 2 }), (round = r - rim);
      }
      g.save();
      g.beginPath();
      g.roundRect(lit.x, lit.y, lit.w, lit.h, round);
      g.clip();
      const k = Math.max(lit.w / img.width, lit.h / img.height), iw = img.width * k, ih = img.height * k;
      g.imageSmoothingQuality = "high";
      g.drawImage(img, lit.x + Math.min(0, Math.max(lit.w - iw, lit.w / 2 - iw * PHOTOS[photo][1])), lit.y + (lit.h - ih) / 2, iw, ih);
      const low = g.createLinearGradient(0, lit.y + lit.h * 0.6, 0, lit.y + lit.h);
      low.addColorStop(0, "#00000000");
      low.addColorStop(1, "#000000b0");
      g.fillStyle = low;
      g.fillRect(lit.x, lit.y, lit.w, lit.h);
      g.restore();
      if (kind === "phone") box(W * 0.36, lit.y + W * 0.045, W * 0.28, W * 0.075, W * 0.04, "#0b0b0d");
      const s = { pic: e, w: W, h: H, lit };
      made.set(key, s);
      return s;
    };
    PHOTOS.forEach(([file], i) => {
      const img = new Image();
      img.src = photoUrl(file);
      void img.decode().then(() => !gone && ((photos[i] = img), still && draw(performance.now())), () => {});
    });

    /** Only its outline, and how far the video on it has come. */
    const line = (kind: Kind, x: number, y: number, s: Screen, light: number, t: number) => {
      const L = s.lit, W = s.w, H = s.h;
      c.globalAlpha = 0.15 * light;
      c.strokeStyle = "#fff";
      c.lineWidth = 1.3;
      c.beginPath();
      if (kind === "laptop") {
        c.roundRect(x + W * 0.07, y, W * 0.86, H * 0.93, H * 0.04);
        c.roundRect(x, y + H * 0.93, W, H * 0.07, [2, 2, H * 0.05, H * 0.05]);
      } else c.roundRect(x, y, W, H, (kind === "tablet" ? H * 0.06 : Math.min(W, H) * 0.16));
      if (kind === "phone") c.roundRect(x + W * 0.36, y + W * 0.08, W * 0.28, W * 0.06, W * 0.03);
      c.stroke();
      const loads = part(t, 6.4, 10), there = part(t, 10, 10.4), shown = part(t, 0.3, 1.2) * (1 - part(t, 14, 14.9)), lx = x + L.x + L.w * 0.1, lw = L.w * 0.8, ly = y + L.y + L.h * 0.88;
      c.globalAlpha = 0.12 * light * shown;
      c.fillStyle = "#fff";
      c.fillRect(lx, ly, lw, 2);
      c.globalAlpha = (loads > 0 ? 0.55 : 0.3) * light * shown;
      c.fillStyle = there > 0.5 ? GREEN : loads > 0 ? ORANGE : "#fff";
      c.fillRect(lx, ly, lw * (loads > 0 ? loads : part(t, 0.6, 6.2)), 2);
      // A play sign, and a tick once it is there.
      const mx = x + L.x + L.w / 2, my = y + L.y + L.h / 2, z = Math.min(L.w, L.h) * 0.11;
      c.globalAlpha = (there > 0.5 ? 0.5 : 0.17) * light * (there > 0.5 ? shown : 1);
      c.strokeStyle = there > 0.5 ? GREEN : "#fff";
      c.lineWidth = 1.6;
      c.lineJoin = c.lineCap = "round";
      c.beginPath();
      if (there > 0.5) c.moveTo(mx - z, my), c.lineTo(mx - z * 0.25, my + z * 0.7), c.lineTo(mx + z, my - z * 0.7);
      else c.moveTo(mx - z * 0.6, my - z * 0.85), c.lineTo(mx + z * 0.9, my), c.lineTo(mx - z * 0.6, my + z * 0.85), c.closePath();
      c.stroke();
    };

    const draw = (ms: number) => {
      if (!w || !h || !el.clientWidth) return;
      sec += Math.min(0.1, (ms - last) / 1000) * (calm ? CALM : 1);
      last = ms;
      c.setTransform(d, 0, 0, d, 0, 0);
      c.clearRect(0, 0, w, h);
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.direction = "rtl";
      // Far ones first: smaller, darker, slower.
      const near = Math.round(Math.min(330, Math.max(160, h * 0.325))), far = Math.round(near * 0.62);
      const rows = [
        { y: h * 0.33, high: far, speed: 9, light: 0.42, from: 3 },
        { y: h * 0.67, high: far, speed: 10.5, light: 0.42, from: 7 },
        { y: h * 0.5, high: Math.round(near * 0.8), speed: 15, light: 0.72, from: 1 },
        { y: h * 0.155, high: near, speed: 21, light: 1, from: 0 },
        { y: h * 0.845, high: near, speed: 24, light: 1, from: 5 },
      ];
      rows.forEach((row, r) => {
        // One round of the row, as long as all its kinds.
        const gap = row.high * 0.2, wide = ORDER.map((k) => row.high * TALL[k] * SHAPE[k] + gap), round = wide.reduce((a, b) => a + b, 0), moved = sec * row.speed + r * 517;
        for (let lap = Math.floor((moved - w - round) / round); lap * round < moved + round; lap++) {
          let x0 = w + round - (moved - lap * round) - round; // the lap's own beginning
          ORDER.forEach((_, j) => {
            const kind = ORDER[(j + row.from) % ORDER.length], width = wide[(j + row.from) % ORDER.length], x = x0;
            x0 += width;
            if (x > w || x + width < 0) return;
            const id = lap * ORDER.length + j, photo = ((((id * 5 + r * 3) % PHOTOS.length) + PHOTOS.length) % PHOTOS.length), s = screen(kind, photo, row.high);
            if (!s) return;
            if (calm) return line(kind, x, row.y - s.h / 2 + Math.sin(sec * 0.5 + id * 1.9) * 4, s, row.light, ((((sec / LIFE + id * 0.618034 + r * 0.37) % 1) + 1) % 1) * LIFE);
            const y = row.y - s.h / 2 + Math.sin(sec * 0.5 + id * 1.9) * 4;
            c.globalAlpha = 1;
            c.fillStyle = "#1f1f22";
            c.drawImage(s.pic, x - 2, y - 2, s.w + 4, s.h + 4);
            // What happens on it: watched, downloaded, there.
            const t = ((((sec / LIFE + id * 0.618034 + r * 0.37) % 1) + 1) % 1) * LIFE, L = s.lit, small = Math.max(10, Math.min(14, row.high * 0.052));
            const lx = x + L.x + L.w * 0.08, lw = L.w * 0.84, ly = y + L.y + L.h - small * (kind === "phone" ? 1.9 : 1.1);
            const loads = part(t, 6.4, 10), there = part(t, 10, 10.4), shown = part(t, 0.3, 0.9) * (1 - part(t, 14.2, 14.9));
            c.globalAlpha = 0.35 * shown;
            c.fillStyle = "#fff";
            c.beginPath();
            c.roundRect(lx, ly, lw, 3, 1.5);
            c.fill();
            c.globalAlpha = shown;
            c.fillStyle = there > 0.5 ? GREEN : loads > 0 ? ORANGE : "#fff";
            c.beginPath();
            c.roundRect(lx, ly, lw * (loads > 0 ? loads : part(t, 0.6, 6.2)), 3, 1.5);
            c.fill();
            if (loads > 0) {
              c.globalAlpha = shown * part(t, 6.4, 6.8);
              c.font = `600 ${small}px ${family}`;
              const text = there > 0.5 ? "ירד" : `מוריד ${Math.round(loads * 100)}%`;
              c.fillStyle = there > 0.5 ? GREEN : "#fff";
              c.fillText(text, x + L.x + L.w / 2 - (there > 0.5 ? small * 0.6 : 0), ly - small * 0.95);
              if (there > 0.5) {
                const tx = x + L.x + L.w / 2 + c.measureText(text).width / 2 + small * 0.15, ty = ly - small * 1.05;
                c.strokeStyle = GREEN;
                c.lineWidth = small * 0.16;
                c.lineCap = c.lineJoin = "round";
                c.beginPath();
                c.moveTo(tx, ty + small * 0.05);
                c.lineTo(tx + small * 0.28, ty + small * 0.33);
                c.lineTo(tx + small * 0.8, ty - small * 0.3);
                c.stroke();
              }
            }
            if (row.light < 1) {
              c.globalAlpha = 1 - row.light;
              c.fillStyle = "#1f1f22";
              c.fillRect(x - 3, y - 3, s.w + 6, s.h + 6);
            }
          });
        }
      });
      hide?.(c);
      c.globalAlpha = 1;
    };
    const o = new ResizeObserver(() => {
      if (!el.clientWidth || !el.clientHeight) return;
      (w = el.clientWidth), (h = el.clientHeight), (d = devicePixelRatio);
      (el.width = Math.round(w * d)), (el.height = Math.round(h * d));
      made.clear();
      hide = clear.current && (calm ? clearingList(clear.current, el, 26) : clearing(clear.current, el, 40));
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
      gone = true;
      cancelAnimationFrame(frame);
      o.disconnect();
    };
  }, [clear, calm]);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 -z-10 h-full w-full" style={calm ? { maskImage: "linear-gradient(transparent, #000 70px)" } : under ? { maskImage: "linear-gradient(transparent, #000 90px)" } : undefined} />;
}
