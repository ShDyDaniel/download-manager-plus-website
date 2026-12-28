import type { Paint } from "./fileArt";

/** The photographs of the moving backgrounds (assets/remarks/SOURCES.md has their licences). */
const FILES = import.meta.glob<string>("@/assets/photos/*.jpg", { eager: true, query: "?url", import: "default" });
export const photoUrl = (file: string) => Object.entries(FILES).find(([path]) => path.endsWith(`/${file}.jpg`))![1];

let all: Promise<HTMLImageElement[]> | null = null;
/** All of them, read once. */
export const photos = () =>
  (all ??= Promise.all(
    Object.values(FILES).map(async (url) => {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    }),
  ).catch((e) => {
    all = null;
    throw e;
  }));

/** Fills `w` by `h` with the photograph; `near` is how close the camera is, and `at`
 *  (-1..1) where it looks. */
function shoot(c: CanvasRenderingContext2D, img: HTMLImageElement, x: number, w: number, h: number, near = 1, at = 0) {
  const k = Math.max(w / img.width, h / img.height) * near, iw = img.width * k, ih = img.height * k;
  c.save();
  c.beginPath();
  c.rect(x, 0, w, h);
  c.clip();
  c.imageSmoothingQuality = "high";
  c.drawImage(img, x + (w - iw) * (0.5 + at * 0.5), (h - ih) / 2, iw, ih);
  c.restore();
}
export const photo = (img: HTMLImageElement): Paint => (c, w, h) => shoot(c, img, 0, w, h);
/** Frames of one shot, in which the camera slowly moves. */
export const reel = (img: HTMLImageElement): Paint => (c, w, h) => {
  const n = Math.max(1, Math.round(w / (h * 1.6))), one = w / n;
  for (let i = 0; i < n; i++) {
    shoot(c, img, i * one, one, h, n > 1 ? 1.14 : 1, n > 1 ? (i / (n - 1)) * 1.6 - 0.8 : 0);
    c.fillStyle = "#1f1f22";
    if (i) c.fillRect(i * one - 0.5, 0, 1, h);
  }
};
/** The picture on a page. */
export const page = (img: HTMLImageElement): Paint => (c, w, h) => {
  c.fillStyle = "#cfcfd3";
  c.fillRect(0, 0, w, h);
  const side = w * 0.12;
  c.save();
  c.translate(0, h * 0.13);
  shoot(c, img, side, w - side * 2, h * 0.56);
  c.restore();
  c.fillStyle = "#85858c";
  [1, 0.94, 0.55].forEach((part, i) => c.fillRect(side, h * (0.76 + i * 0.06), (w - side * 2) * part, h * 0.022));
};
