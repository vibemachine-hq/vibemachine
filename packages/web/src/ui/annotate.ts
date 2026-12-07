/**
 * Screenshot annotations (task VM-1004): the marks the owner draws on an attached image before sending it — rectangle,
 * arrow, text and blur — and how they are burned into a new image. Blur is a coarse pixelation of the region's own
 * pixels written back into the image data before anything else is drawn, so the stored image carries no trace of what
 * was under it (no overlay a viewer could remove). Pure functions over a 2D context interface, tested without a
 * browser.
 */

export const ANNOTATE_TOOLS = ['rect', 'arrow', 'text', 'blur'] as const;
export type AnnotateTool = (typeof ANNOTATE_TOOLS)[number];
export const ANNOTATE_TOOL_LABELS: Record<AnnotateTool, string> = {
  rect: 'Rectangle',
  arrow: 'Arrow',
  text: 'Text',
  blur: 'Blur',
};

/** Marks in image pixels (not screen pixels). */
export type Mark =
  | { tool: 'rect' | 'arrow' | 'blur'; x1: number; y1: number; x2: number; y2: number }
  | { tool: 'text'; x: number; y: number; text: string };

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The colour of rectangles, arrows and text: a red that reads on light and dark screenshots (white halo). */
export const MARK_COLOR = '#e5243b';

/** A dragged box as a rectangle with positive size, clipped to the image. */
export function normRect(x1: number, y1: number, x2: number, y2: number, width: number, height: number): Rect {
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
  const left = clamp(Math.min(x1, x2), width);
  const top = clamp(Math.min(y1, y2), height);
  const right = clamp(Math.max(x1, x2), width);
  const bottom = clamp(Math.max(y1, y2), height);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** Stroke width and text size for an image: readable on a phone screenshot and on a 4K one. */
export function markScale(width: number, height: number): { line: number; font: number; head: number; block: number } {
  const base = Math.max(width, height);
  const line = Math.max(2, Math.round(base / 400));
  return {
    line,
    font: Math.max(14, Math.round(base / 50)),
    head: line * 5,
    block: Math.max(8, Math.round(base / 80)),
  };
}

/** The two outer points of an arrow head at (x2, y2). */
export function arrowHead(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  size: number,
): [[number, number], [number, number]] {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const spread = Math.PI / 7;
  return [
    [x2 - size * Math.cos(angle - spread), y2 - size * Math.sin(angle - spread)],
    [x2 - size * Math.cos(angle + spread), y2 - size * Math.sin(angle + spread)],
  ];
}

/** A mark too small to mean anything (a click without a drag). */
export function isEmptyMark(m: Mark): boolean {
  if (m.tool === 'text') return m.text.trim() === '';
  return Math.abs(m.x2 - m.x1) < 4 && Math.abs(m.y2 - m.y1) < 4;
}

/**
 * Pixelates `rect` of RGBA `data` (width × height) in place: every `block` × `block` cell becomes its mean colour.
 * Cells at the edges are as large as fits.
 */
export function pixelate(data: Uint8ClampedArray, width: number, height: number, rect: Rect, block: number): void {
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
  const x1 = Math.min(width, rect.x + rect.w);
  const y1 = Math.min(height, rect.y + rect.h);
  for (let by = y0; by < y1; by += block) {
    for (let bx = x0; bx < x1; bx += block) {
      const ex = Math.min(x1, bx + block);
      const ey = Math.min(y1, by + block);
      const sum = [0, 0, 0, 0];
      let n = 0;
      for (let y = by; y < ey; y++) {
        for (let x = bx; x < ex; x++) {
          const i = (y * width + x) * 4;
          for (let c = 0; c < 4; c++) sum[c]! += data[i + c]!;
          n++;
        }
      }
      const mean = sum.map((s) => Math.round(s / n));
      for (let y = by; y < ey; y++) {
        for (let x = bx; x < ex; x++) {
          const i = (y * width + x) * 4;
          for (let c = 0; c < 4; c++) data[i + c] = mean[c]!;
        }
      }
    }
  }
}

/** The part of CanvasRenderingContext2D the renderer uses. */
export interface Ctx2D {
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number };
  putImageData(img: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  stroke(): void;
  fill(): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  strokeText(text: string, x: number, y: number): void;
  lineWidth: number;
  lineJoin: CanvasLineJoin;
  lineCap: CanvasLineCap;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textBaseline: CanvasTextBaseline;
}

/**
 * Draws the marks on a context that already holds the image (width × height): blurs first — burned into the pixels —
 * then rectangles, arrows and text on top, so a mark drawn over a blurred area stays visible.
 */
export function drawMarks(ctx: Ctx2D, marks: readonly Mark[], width: number, height: number): void {
  const s = markScale(width, height);
  for (const m of marks) {
    if (m.tool !== 'blur') continue;
    const r = normRect(m.x1, m.y1, m.x2, m.y2, width, height);
    if (r.w === 0 || r.h === 0) continue;
    const img = ctx.getImageData(r.x, r.y, r.w, r.h);
    pixelate(img.data, img.width, img.height, { x: 0, y: 0, w: img.width, h: img.height }, s.block);
    ctx.putImageData(img, r.x, r.y);
  }
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const m of marks) {
    if (m.tool === 'blur') continue;
    // A thin white halo under every mark keeps it readable on red or dark backgrounds.
    for (const [color, extra] of [
      ['#ffffff', 2],
      [MARK_COLOR, 0],
    ] as const) {
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = s.line + extra;
      if (m.tool === 'rect') {
        const r = normRect(m.x1, m.y1, m.x2, m.y2, width, height);
        ctx.strokeRect(r.x, r.y, r.w, r.h);
      } else if (m.tool === 'arrow') {
        const [a, b] = arrowHead(m.x1, m.y1, m.x2, m.y2, s.head);
        ctx.beginPath();
        ctx.moveTo(m.x1, m.y1);
        ctx.lineTo(m.x2, m.y2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(m.x2, m.y2);
        ctx.lineTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (m.tool === 'text') {
        ctx.font = `600 ${s.font}px system-ui, sans-serif`;
        ctx.textBaseline = 'top';
        if (color === '#ffffff') {
          ctx.lineWidth = Math.max(3, Math.round(s.font / 6));
          ctx.strokeText(m.text, m.x, m.y);
        } else {
          ctx.fillText(m.text, m.x, m.y);
        }
      }
    }
  }
}

/** `pasted-….png` → `pasted-…-annotated.png` (always PNG: marks and pixelation stay sharp). */
export function annotatedName(name: string): string {
  const base = name.replace(/\.[A-Za-z0-9]+$/, '').replace(/-annotated$/, '');
  return `${base}-annotated.png`;
}
