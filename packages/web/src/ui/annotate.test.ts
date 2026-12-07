import { describe, expect, it } from 'vitest';
import {
  annotatedName,
  arrowHead,
  drawMarks,
  isEmptyMark,
  markScale,
  normRect,
  pixelate,
  type Ctx2D,
  type Mark,
} from './annotate.js';

/** A checkerboard image: secret pixels a blur must not leave readable. */
function checker(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const v = (x + y) % 2 === 0 ? 255 : 0;
      data.set([v, v, v, 255], i);
    }
  }
  return data;
}

/** A fake 2D context over an RGBA buffer that records the drawing calls in order. */
function fakeCtx(width: number, height: number) {
  const pixels = checker(width, height);
  const calls: string[] = [];
  const ctx: Ctx2D = {
    getImageData(x, y, w, h) {
      calls.push(`get ${x},${y} ${w}x${h}`);
      const data = new Uint8ClampedArray(w * h * 4);
      for (let r = 0; r < h; r++)
        data.set(pixels.subarray(((y + r) * width + x) * 4, ((y + r) * width + x + w) * 4), r * w * 4);
      return { data, width: w, height: h };
    },
    putImageData(img, x, y) {
      calls.push(`put ${x},${y}`);
      for (let r = 0; r < img.height; r++) {
        pixels.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), ((y + r) * width + x) * 4);
      }
    },
    beginPath: () => calls.push('beginPath'),
    moveTo: (x, y) => calls.push(`moveTo ${x},${y}`),
    lineTo: (x, y) => calls.push(`lineTo ${Math.round(x)},${Math.round(y)}`),
    closePath: () => calls.push('closePath'),
    stroke: () => calls.push('stroke'),
    fill: () => calls.push('fill'),
    strokeRect: (x, y, w, h) => calls.push(`strokeRect ${x},${y} ${w}x${h}`),
    fillText: (t, x, y) => calls.push(`fillText ${t} ${x},${y}`),
    strokeText: (t, x, y) => calls.push(`strokeText ${t} ${x},${y}`),
    lineWidth: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    strokeStyle: '#000',
    fillStyle: '#000',
    font: '',
    textBaseline: 'alphabetic',
  };
  return { ctx, pixels, calls };
}

const px = (pixels: Uint8ClampedArray, width: number, x: number, y: number) =>
  Array.from(pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4));

describe('screenshot annotations (VM-1004)', () => {
  it('pixelate: each block becomes its mean colour; nothing outside the region changes', () => {
    const data = checker(8, 8);
    pixelate(data, 8, 8, { x: 0, y: 0, w: 4, h: 4 }, 2);
    // A 2×2 block of a checkerboard averages to grey: the pattern under it is gone.
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) expect(px(data, 8, x, y)).toEqual([128, 128, 128, 255]);
    expect(px(data, 8, 4, 0)).toEqual([255, 255, 255, 255]);
    expect(px(data, 8, 5, 0)).toEqual([0, 0, 0, 255]);
    expect(px(data, 8, 0, 4)).toEqual([255, 255, 255, 255]);
  });

  it('blur is burned into the image data before the other marks are drawn over it', () => {
    const width = 64;
    const height = 48;
    const { ctx, pixels, calls } = fakeCtx(width, height);
    const before = checker(width, height);
    const marks: Mark[] = [
      { tool: 'rect', x1: 2, y1: 2, x2: 30, y2: 20 },
      // Dragged right to left, partly outside the image: clipped.
      { tool: 'blur', x1: 40, y1: 30, x2: 8, y2: 60 },
      { tool: 'text', x: 5, y: 5, text: 'here' },
    ];
    drawMarks(ctx, marks, width, height);
    expect(calls.slice(0, 2)).toEqual(['get 8,30 32x18', 'put 8,30']);
    expect(calls.indexOf('put 8,30')).toBeLessThan(calls.findIndex((c) => c.startsWith('strokeRect')));
    // Inside the blurred region no pixel keeps the checkerboard: every block is one flat colour.
    const block = markScale(width, height).block;
    for (let y = 30; y < 48; y++) {
      for (let x = 8; x < 40; x++) {
        const bx = 8 + Math.floor((x - 8) / block) * block;
        const by = 30 + Math.floor((y - 30) / block) * block;
        expect(px(pixels, width, x, y)).toEqual(px(pixels, width, bx, by));
      }
    }
    expect(px(pixels, width, 9, 31)).not.toEqual(px(before, width, 9, 31));
    // Outside it the image is as it was.
    expect(px(pixels, width, 50, 10)).toEqual(px(before, width, 50, 10));
    expect(px(pixels, width, 3, 29)).toEqual(px(before, width, 3, 29));
    // Rectangle and text with a white halo first, then the red mark.
    expect(calls.filter((c) => c.startsWith('strokeRect'))).toEqual(['strokeRect 2,2 28x18', 'strokeRect 2,2 28x18']);
    expect(calls.filter((c) => c.includes('here'))).toEqual(['strokeText here 5,5', 'fillText here 5,5']);
  });

  it('arrows end in a head at the end point; empty marks and names', () => {
    const { ctx, calls } = fakeCtx(400, 300);
    drawMarks(ctx, [{ tool: 'arrow', x1: 10, y1: 10, x2: 110, y2: 10 }], 400, 300);
    expect(calls).toContain('moveTo 10,10');
    expect(calls).toContain('lineTo 110,10');
    const [a, b] = arrowHead(10, 10, 110, 10, 10);
    expect(a[0]).toBeLessThan(110);
    expect(b[0]).toBeLessThan(110);
    expect(Math.sign(a[1] - 10)).toBe(-Math.sign(b[1] - 10));
    expect(isEmptyMark({ tool: 'rect', x1: 5, y1: 5, x2: 6, y2: 7 })).toBe(true);
    expect(isEmptyMark({ tool: 'blur', x1: 5, y1: 5, x2: 30, y2: 7 })).toBe(false);
    expect(isEmptyMark({ tool: 'text', x: 1, y: 1, text: '  ' })).toBe(true);
    expect(normRect(50, 40, -10, 500, 100, 100)).toEqual({ x: 0, y: 40, w: 50, h: 60 });
    expect(annotatedName('pasted-2026-12-07-101500.jpg')).toBe('pasted-2026-12-07-101500-annotated.png');
    expect(annotatedName('shot-annotated.png')).toBe('shot-annotated.png');
  });
});
