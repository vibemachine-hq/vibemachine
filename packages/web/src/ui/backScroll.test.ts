import { describe, expect, it } from 'vitest';
import { BackScroll, MAX_ENTRIES, RESTORE_MS } from './backScroll.js';

/** A `#main` that clamps its offset like a browser, a history entry and a hand-driven frame clock. */
function setup(height = 3000) {
  let top = 0;
  let now = 0;
  let entry = 'list';
  let next: (() => void) | null = null;
  const main = {
    clientHeight: 800,
    scrollHeight: height,
    get scrollTop() {
      return top;
    },
    set scrollTop(v: number) {
      top = Math.max(0, Math.min(v, main.scrollHeight - main.clientHeight));
    },
  };
  const s = new BackScroll(main, {
    entryKey: () => entry,
    now: () => now,
    frame: (cb) => {
      next = cb;
      return () => (next = null);
    },
  });
  return {
    s,
    main,
    /** The browser moves to an entry; the page follows with `draw`. */
    leave: (key: string) => (entry = key),
    draw(key: string, pop: boolean, h: number) {
      entry = key;
      main.scrollHeight = h;
      main.scrollTop = top;
      s.moved(key, pop);
      s.scrolled();
    },
    scroll(y: number) {
      main.scrollTop = y;
      s.scrolled();
    },
    tick(ms = 16) {
      now += ms;
      const cb = next;
      next = null;
      cb?.();
    },
    waiting: () => next !== null,
  };
}

describe('BackScroll (VM-2612)', () => {
  it('Back puts the list where it was left, Forward the page after it', () => {
    const t = setup();
    t.draw('list', true, 3000);
    t.scroll(1500);
    t.draw('run', false, 1200);
    t.scroll(100);
    t.draw('list', true, 3000);
    expect(t.main.scrollTop).toBe(1500);
    t.draw('run', true, 1200);
    expect(t.main.scrollTop).toBe(100);
  });

  it('waits for a list that loads again, and keeps its place when the owner leaves before that', () => {
    const t = setup();
    t.draw('list', true, 3000);
    t.scroll(1500);
    t.draw('run', false, 800);
    t.draw('list', true, 800);
    t.tick();
    expect(t.main.scrollTop).toBe(0);
    t.draw('run', true, 800);
    t.draw('list', true, 800);
    t.main.scrollHeight = 3000;
    t.tick();
    expect(t.main.scrollTop).toBe(1500);
    expect(t.waiting()).toBe(false);
  });

  it('the owner scrolling ends the wait; a list that stays shorter ends at its end', () => {
    const t = setup();
    t.draw('list', true, 3000);
    t.scroll(1500);
    t.draw('run', false, 800);
    t.draw('list', true, 1000);
    t.s.stop();
    expect(t.waiting()).toBe(false);
    t.scroll(50);
    t.draw('run', true, 800);
    t.draw('list', true, 3000);
    expect(t.main.scrollTop).toBe(50);
    t.scroll(1500);
    t.draw('run', true, 800);
    t.draw('list', true, 1000);
    t.tick(RESTORE_MS);
    expect(t.main.scrollTop).toBe(200);
    expect(t.waiting()).toBe(false);
  });

  it('a section link that resets the scroll before its page is drawn does not lose the place', () => {
    const t = setup();
    t.draw('list', true, 3000);
    t.scroll(1500);
    t.leave('board');
    t.scroll(0);
    t.draw('board', false, 3000);
    t.draw('list', true, 3000);
    expect(t.main.scrollTop).toBe(1500);
  });

  it('a new page is left alone, and a filter that replaces the entry keeps the offset it has', () => {
    const t = setup();
    t.draw('list', true, 3000);
    t.scroll(700);
    t.draw('filtered', false, 3000);
    expect(t.main.scrollTop).toBe(700);
    t.draw('run', false, 800);
    t.draw('filtered', true, 3000);
    expect(t.main.scrollTop).toBe(700);
  });

  it('forgets the oldest entries', () => {
    const t = setup();
    t.draw('list', true, 3000);
    t.scroll(1500);
    for (let i = 0; i < MAX_ENTRIES; i++) t.draw(`p${i}`, false, 800);
    t.draw('list', true, 3000);
    expect(t.main.scrollTop).toBe(0);
  });
});
