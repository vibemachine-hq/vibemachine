// A menu opened from a button stays on screen above the tab bar (VM-2097).
import { describe, expect, it } from 'vitest';
import { menuPlacement } from './menuPlacement.js';

const phone = { width: 390, height: 844 };

describe('menuPlacement', () => {
  it('opens below the button when the menu fits above the tab bar', () => {
    expect(menuPlacement({ top: 100, bottom: 144, right: 380 }, 190, phone, 53)).toEqual({
      position: 'fixed',
      right: 10,
      top: 148,
      maxHeight: 844 - 53 - 8 - 148,
      overflowY: 'auto',
    });
  });

  it("flips above the button of the last lane, whose menu would run under the tab bar (the bug hunt's case)", () => {
    const p = menuPlacement({ top: 766, bottom: 810, right: 380 }, 190, phone, 53);
    expect(p).toMatchObject({ position: 'fixed', bottom: 844 - 766 + 4, right: 10 });
    expect(p.top).toBeUndefined();
    expect(p.maxHeight).toBe(766 - 4 - 8);
  });

  it('keeps the side with more room when it fits on neither, scrolling inside', () => {
    const tiny = { width: 390, height: 300 };
    expect(menuPlacement({ top: 60, bottom: 100, right: 380 }, 400, tiny)).toMatchObject({ top: 104, maxHeight: 188 });
    expect(menuPlacement({ top: 240, bottom: 280, right: 380 }, 400, tiny)).toMatchObject({
      bottom: 64,
      maxHeight: 228,
    });
  });
});
