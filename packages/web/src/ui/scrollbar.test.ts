import { describe, expect, it } from 'vitest';
import { onOwnScrollbar } from './scrollbar.js';

const box = (clientWidth: number, scrollHeight: number) => ({
  offsetWidth: 1280,
  clientWidth,
  clientHeight: 800,
  scrollHeight,
  getBoundingClientRect: () => ({ right: 1280 }) as DOMRect,
});

describe('a press on the scrollbar of a backdrop is not a press beside the form (VM-2642)', () => {
  it('a scrollbar with a width of its own', () => {
    expect(onOwnScrollbar(box(1265, 1400), 1272)).toBe(true);
    expect(onOwnScrollbar(box(1265, 1400), 1265)).toBe(true);
    expect(onOwnScrollbar(box(1265, 1400), 1264)).toBe(false);
  });
  it('an overlay scrollbar lies over the edge', () => {
    expect(onOwnScrollbar(box(1280, 1400), 1275)).toBe(true);
    expect(onOwnScrollbar(box(1280, 1400), 1200)).toBe(false);
  });
  it('a form that fits has none: the edge closes it', () => {
    expect(onOwnScrollbar(box(1280, 800), 1279)).toBe(false);
  });
});
