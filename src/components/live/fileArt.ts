/** What sounds look like in the moving backgrounds, and what all of these backgrounds share.
 *  Their pictures are photographs (photos.ts). */
export type Rnd = () => number;
export type Paint = (c: CanvasRenderingContext2D, w: number, h: number, seed: number) => void;
export const random = (seed: number): Rnd => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

const wave = (ink: string): Paint => (c, w, h, seed) => {
  const rnd = random(seed * 104729 + 5);
  c.fillStyle = "#2b2c30";
  c.fillRect(0, 0, w, h);
  c.fillStyle = ink;
  let loud = 0.5, to = 0.5;
  for (let x = 1.5; x < w - 1; x += 1.5) {
    if (rnd() < 0.07) to = rnd() < 0.2 ? 0.05 : 0.25 + rnd() * 0.75;
    loud += (to - loud) * 0.22;
    const v = Math.max(0.6, loud * (0.45 + rnd() * 0.55) * h * 0.43);
    c.fillRect(x, h / 2 - v, 1, v * 2);
  }
};
export const sound = wave("#8fb3bd"), effect = wave("#c39a6b");

/** A file, `w` by `h`, drawn once for a screen of `d` dots. */
export function print(paint: Paint, w: number, h: number, seed: number, d: number) {
  const e = document.createElement("canvas"), g = e.getContext("2d")!;
  e.width = Math.round(w * d);
  e.height = Math.round(h * d);
  g.scale(d, d);
  g.beginPath();
  g.roundRect(0, 0, w, h, 4);
  g.clip();
  paint(g, w, h, seed);
  return e;
}

/** Takes away what a moving background drew under the writing in front of it, with an
 *  edge too soft to be seen. Made once for a size, and laid over every frame. */
export function clearing(writing: HTMLElement, canvas: HTMLElement, soft: number) {
  const box = writing.getBoundingClientRect(), me = canvas.getBoundingClientRect(), e = document.createElement("canvas"), g = e.getContext("2d")!;
  (e.width = canvas.clientWidth), (e.height = canvas.clientHeight);
  g.filter = `blur(${soft}px)`;
  g.beginPath();
  g.roundRect(box.left - me.left - soft * 0.7, box.top - me.top - soft * 0.7, box.width + soft * 1.4, box.height + soft * 1.4, 30);
  g.fill();
  g.fill();
  return (c: CanvasRenderingContext2D) => {
    c.globalAlpha = 1;
    c.globalCompositeOperation = "destination-out";
    c.drawImage(e, 0, 0, canvas.clientWidth, canvas.clientHeight);
    c.globalCompositeOperation = "source-over";
  };
}

/** The same around everything in a list, wherever it was scrolled to. */
export function clearingList(list: HTMLElement, canvas: HTMLElement, soft: number) {
  const e = document.createElement("canvas"), g = e.getContext("2d")!, small = 0.25; // it is only a blur
  let was = "";
  return (c: CanvasRenderingContext2D) => {
    const me = canvas.getBoundingClientRect();
    const boxes = [...list.querySelectorAll("li, h2, [data-clear]")].map((x) => x.getBoundingClientRect()).filter((b) => b.bottom > me.top - 80 && b.top < me.bottom + 80);
    const is = boxes.map((b) => `${Math.round(b.left)},${Math.round(b.top)},${Math.round(b.width)},${Math.round(b.height)}`).join() + `|${canvas.clientWidth},${canvas.clientHeight}`;
    if (is !== was) {
      was = is;
      (e.width = Math.ceil(canvas.clientWidth * small)), (e.height = Math.ceil(canvas.clientHeight * small));
      g.scale(small, small);
      g.filter = `blur(${soft * small}px)`;
      g.beginPath();
      for (const b of boxes) g.roundRect(b.left - me.left - soft * 0.8, b.top - me.top - soft * 0.8, b.width + soft * 1.6, b.height + soft * 1.6, 20);
      g.fill();
      g.fill();
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = "destination-out";
    c.drawImage(e, 0, 0, canvas.clientWidth, canvas.clientHeight);
    c.globalCompositeOperation = "source-over";
  };
}
/** Behind a list the backgrounds are quiet: thin lines without pictures or words, this
 *  much slower. Pictures there looked like more of the user's own projects. */
export const CALM = 0.25;
