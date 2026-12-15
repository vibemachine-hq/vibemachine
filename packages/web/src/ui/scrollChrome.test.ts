import { describe, expect, it } from 'vitest';
import { CHROME_INTENT_MS, CHROME_SETTLE_MS, ChromeFollower, nextChromeHidden } from './scrollChrome.js';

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

  it('a page that would no longer scroll past the top area with the chrome hidden keeps it (VM-1838)', () => {
    // 100 px to scroll with a 76 px chrome: hidden, only 24 px would be left, the clamp would show it again.
    expect(nextChromeHidden(false, 60, 100, 100, 76)).toBe(false);
    expect(nextChromeHidden(false, 60, 140, 140, 76)).toBe(true);
    // Hidden already: `max` is the hidden layout's.
    expect(nextChromeHidden(true, 90, 100, 100, 76)).toBe(true);
  });
});

describe('ChromeFollower (VM-1838)', () => {
  const at = () => {
    let t = 1_000;
    return { now: () => t, wait: (ms: number) => (t += ms) };
  };

  it('ignores the scrolls of its own slide: a clamp after hiding does not show the chrome again', () => {
    const clock = at();
    const f = new ChromeFollower(0, clock.now);
    expect(f.scrolled(300, 1000, 76)).toBe(true);
    expect(f.hidden).toBe(true);
    // #main grows by the chrome's height while it slides away; the browser clamps or anchors the position upwards.
    clock.wait(16);
    expect(f.scrolled(250, 924, 76)).toBe(false);
    clock.wait(100);
    expect(f.scrolled(224, 924, 76)).toBe(false);
    expect(f.hidden).toBe(true);
    // After the slide a real move up shows it, measured from where the page is (224), not from before the slide.
    clock.wait(CHROME_SETTLE_MS);
    expect(f.scrolled(220, 924, 76)).toBe(false);
    expect(f.scrolled(200, 924, 76)).toBe(true);
    expect(f.hidden).toBe(false);
  });

  it('a clamp that flips the state each slide no longer keeps flapping', () => {
    const clock = at();
    const f = new ChromeFollower(0, clock.now);
    let flips = 0;
    // A page whose layout answers every slide with a 30 px jump the other way, frame after frame.
    let top = 300;
    for (let frame = 0; frame < 120; frame++) {
      top += frame % 2 ? -30 : 30;
      if (f.scrolled(top, 1000, 76)) flips++;
      clock.wait(16);
    }
    expect(flips).toBeLessThanOrEqual(1 + Math.ceil((120 * 16) / CHROME_SETTLE_MS));
    expect(flips).toBeLessThan(10);
  });

  it('follows the owner again once the slide settled', () => {
    const clock = at();
    const f = new ChromeFollower(0, clock.now);
    expect(f.scrolled(200, 2000, 76)).toBe(true);
    clock.wait(CHROME_SETTLE_MS + 1);
    expect(f.scrolled(400, 2000, 76)).toBe(false);
    expect(f.scrolled(300, 2000, 76)).toBe(true);
    expect(f.hidden).toBe(false);
  });
});

describe('ChromeFollower: only the owner moves the chrome (VM-2083)', () => {
  const at = () => {
    let t = 1_000;
    return { now: () => t, wait: (ms: number) => (t += ms) };
  };

  it("the page's own jump to the end (a chat opening) keeps the chrome", () => {
    const clock = at();
    const f = new ChromeFollower(0, clock.now, true);
    expect(f.scrolled(282, 282, 76)).toBe(false);
    expect(f.hidden).toBe(false);
    // The owner then scrolls up and down: measured from where the page is.
    f.input();
    clock.wait(16);
    expect(f.scrolled(180, 282, 76)).toBe(false);
    expect(f.scrolled(260, 282, 76)).toBe(true);
    expect(f.hidden).toBe(true);
  });

  it("a flick's momentum is still the owner's; a scroll long after the last touch is not", () => {
    const clock = at();
    const f = new ChromeFollower(0, clock.now, true);
    f.input();
    // Momentum: scrolls keep coming after the finger left, each within the window of the one before.
    for (let i = 1; i <= 10; i++) {
      clock.wait(CHROME_INTENT_MS / 2);
      f.scrolled(100 + i * 20, 2000, 76);
    }
    expect(f.hidden).toBe(true);
    clock.wait(CHROME_SETTLE_MS + CHROME_INTENT_MS + 1);
    // New messages followed long after: no direction.
    expect(f.scrolled(80, 2000, 76)).toBe(false);
    expect(f.hidden).toBe(true);
  });
});
