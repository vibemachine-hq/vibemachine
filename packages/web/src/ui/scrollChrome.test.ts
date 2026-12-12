import { describe, expect, it } from 'vitest';
import { nextChromeHidden } from './scrollChrome.js';

describe('nextChromeHidden (VM-1627)', () => {
  it('scrolling down past the top area hides the chrome; up brings it back', () => {
    expect(nextChromeHidden(false, 100, 200, 2000)).toBe(true);
    expect(nextChromeHidden(true, 400, 300, 2000)).toBe(false);
  });

  it('the top of the page and a page that cannot scroll always show it', () => {
    expect(nextChromeHidden(true, 80, 40, 2000)).toBe(false);
    expect(nextChromeHidden(true, 10, 30, 2000)).toBe(false);
    expect(nextChromeHidden(true, 0, 40, 40)).toBe(false);
  });

  it('jitter and the bounce at the bottom change nothing', () => {
    expect(nextChromeHidden(true, 500, 497, 2000)).toBe(true);
    expect(nextChromeHidden(false, 500, 503, 2000)).toBe(false);
    expect(nextChromeHidden(true, 2000, 1990, 2000)).toBe(false);
    expect(nextChromeHidden(true, 2000, 2000, 2000)).toBe(true);
  });
});
