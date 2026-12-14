import { describe, expect, it } from 'vitest';
import { hasMoreBelow } from './moreBelow.js';

describe('hasMoreBelow (VM-1944)', () => {
  it('is true only while content is hidden below the visible part', () => {
    // The 1024x768 rail: a 443 px list with 478 px of entries and pins.
    expect(hasMoreBelow({ scrollTop: 0, clientHeight: 443, scrollHeight: 478 })).toBe(true);
    expect(hasMoreBelow({ scrollTop: 35, clientHeight: 443, scrollHeight: 478 })).toBe(false);
    // Fractional layout leaves a sub-pixel rest at the end.
    expect(hasMoreBelow({ scrollTop: 34.5, clientHeight: 443, scrollHeight: 478 })).toBe(false);
    // Everything fits.
    expect(hasMoreBelow({ scrollTop: 0, clientHeight: 600, scrollHeight: 478 })).toBe(false);
  });
});
