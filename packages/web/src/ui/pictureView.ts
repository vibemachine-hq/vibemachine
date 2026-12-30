/**
 * Geometry of the picture viewer and the chat's picture carousel (task VM-3121), free of the DOM so it can be tested.
 * Points and pans are in CSS pixels from the middle of the stage; a scale of 1 shows one picture pixel per CSS pixel.
 */
export interface Size {
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

/** `x`, `y`: where the picture's middle is, from the middle of the stage. */
export interface View extends Point {
  scale: number;
}

/** Largest zoom: a 640x480 screenshot's pixels become 8x8 blocks. */
export const MAX_SCALE = 8;

/** The zooms the + and - buttons stop at. */
const STEPS = [0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, MAX_SCALE];

/** The scale that shows the whole picture; a picture smaller than the stage keeps its own size. */
export function fitScale(pic: Size, stage: Size): number {
  if (pic.w <= 0 || pic.h <= 0 || stage.w <= 0 || stage.h <= 0) return 1;
  return Math.min(1, stage.w / pic.w, stage.h / pic.h);
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Keeps the picture on the stage: it pans only as far as its edges, and stays centred where it fits. */
export function clampView(v: View, pic: Size, stage: Size): View {
  const scale = clamp(v.scale, fitScale(pic, stage), MAX_SCALE);
  const mx = Math.max(0, (pic.w * scale - stage.w) / 2);
  const my = Math.max(0, (pic.h * scale - stage.h) / 2);
  // `+ 0` turns -0 into 0.
  return { scale, x: clamp(v.x, -mx, mx) + 0, y: clamp(v.y, -my, my) + 0 };
}

/** Zooms to `scale` with the picture's spot under `at` staying there. */
export function zoomAt(v: View, scale: number, at: Point, pic: Size, stage: Size): View {
  const to = clamp(scale, fitScale(pic, stage), MAX_SCALE);
  const k = to / v.scale;
  return clampView({ scale: to, x: at.x - (at.x - v.x) * k, y: at.y - (at.y - v.y) * k }, pic, stage);
}

/** The next zoom step in or out, never below the fitted size. */
export function stepScale(scale: number, dir: 1 | -1, fit: number): number {
  const next =
    dir > 0
      ? (STEPS.find((s) => s > scale * 1.01) ?? MAX_SCALE)
      : ([...STEPS].reverse().find((s) => s < scale * 0.99) ?? fit);
  return clamp(next, fit, MAX_SCALE);
}

/** Whether a scale is above the fitted size (rounding aside): then dragging pans instead of changing the picture. */
export const isZoomed = (scale: number, fit: number) => scale > fit * 1.001;

/** What a double click zooms to: the real size, at most 4 times the fitted one; double size where it already fits. */
export function doubleScale(fit: number): number {
  return fit > 0.75 ? 2 : Math.min(1, fit * 4);
}

/** Whether a point lies on the picture (false: a click there is beside it). */
export function onPicture(at: Point, v: View, pic: Size): boolean {
  return Math.abs(at.x - v.x) <= (pic.w * v.scale) / 2 && Math.abs(at.y - v.y) <= (pic.h * v.scale) / 2;
}

/** The factor of one wheel event; a trackpad pinch arrives as small steps with Ctrl. */
export function wheelFactor(e: { deltaY: number; deltaMode: number; ctrlKey: boolean }): number {
  const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
  return Math.exp(-clamp(px, -200, 200) * (e.ctrlKey ? 0.01 : 0.002));
}

/** Which way a finger's horizontal swipe goes: 1 = next, -1 = previous, 0 = too short or mostly vertical. */
export function swipeStep(dx: number, dy: number, ms: number): -1 | 0 | 1 {
  const far = Math.abs(dx) >= 70 || (Math.abs(dx) >= 25 && Math.abs(dx) / Math.max(1, ms) > 0.4);
  if (!far || Math.abs(dx) < Math.abs(dy)) return 0;
  return dx < 0 ? 1 : -1;
}

/** Bytes behind a base64 `data:` URL, null for any other address. */
export function dataUrlSize(src: string): number | null {
  const m = /^data:[^,]*;base64,/.exec(src);
  if (!m) return null;
  const body = src.length - m[0].length;
  return Math.floor((body * 3) / 4) - (src.endsWith('==') ? 2 : src.endsWith('=') ? 1 : 0);
}

/** The carousel's scroll state: slide starts, and how far it can scroll. */
export interface Strip {
  starts: readonly number[];
  max: number;
}

/** The slide a carousel scrolled to `left` is at; at its end that is the last one. */
export function slideAt(left: number, { starts, max }: Strip): number {
  if (max > 2 && left >= max - 2) return starts.length - 1;
  let best = 0;
  for (const [i, s] of starts.entries()) if (Math.abs(s - left) < Math.abs(starts[best]! - left)) best = i;
  return best;
}

/** Where Previous/Next scrolls to from `left`: the next place that really moves the strip; null at its end. */
export function slideTarget(left: number, dir: 1 | -1, { starts, max }: Strip): number | null {
  const places = starts.map((s) => Math.min(s, max));
  if (dir > 0) return places.find((p) => p > left + 2) ?? null;
  return places.reverse().find((p) => p < left - 2) ?? null;
}
