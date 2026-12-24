// Tab rows keep their active item in view (VM-353); the project tabs' More toggle counts as one (VM-1258).
import { describe, expect, it } from 'vitest';
import { ACTIVE_ITEM, bringActiveIntoView, holdingInView, holdInView } from './scroll.js';

/** A 390 px wide row whose active item sits at `left…right` (viewport px); records the selector it was asked for. */
function row(item: { left: number; right: number } | null) {
  const asked: string[] = [];
  const r = {
    scrollLeft: 0,
    getBoundingClientRect: () => ({ left: 0, right: 390 }),
    querySelector: (sel: string) => {
      asked.push(sel);
      return item ? { getBoundingClientRect: () => item } : null;
    },
  };
  return { el: r as unknown as HTMLElement & { scrollLeft: number }, asked };
}

describe('bringActiveIntoView', () => {
  it('looks for the current page link and for a control standing for it (the More toggle)', () => {
    expect(ACTIVE_ITEM).toContain('[aria-current="page"]');
    expect(ACTIVE_ITEM).toContain('[data-current-tab]');
    const r = row({ left: 795, right: 870 });
    bringActiveIntoView(r.el);
    expect(r.asked).toEqual([ACTIVE_ITEM]);
    // The More toggle at 795–870 in a 390 px row (the audit's /projects/shop/repos): scrolled to 24 px from the edge.
    expect(r.el.scrollLeft).toBe(771);
  });

  it('leaves the row alone when the item is already in view or there is none', () => {
    const inView = row({ left: 100, right: 180 });
    bringActiveIntoView(inView.el);
    expect(inView.el.scrollLeft).toBe(0);
    const none = row(null);
    bringActiveIntoView(none.el);
    expect(none.el.scrollLeft).toBe(0);
  });
});

// A `?setting=` jump stays on its key while the groups above it load (VM-1374).
describe('holdInView', () => {
  function setup() {
    let t = 0;
    let next: (() => void) | null = null;
    const clock = {
      frame: (cb: () => void) => {
        next = cb;
        return 1;
      },
      cancel: () => {
        next = null;
      },
      now: () => t,
    };
    const listeners = new Map<string, () => void>();
    const target = {
      addEventListener: (e: string, cb: () => void) => listeners.set(e, cb),
      removeEventListener: (e: string) => listeners.delete(e),
    } as unknown as Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
    const el = {
      top: 900,
      isConnected: true,
      jumps: 0,
      scrollIntoView() {
        this.jumps++;
        this.top = 350;
      },
      getBoundingClientRect() {
        return { top: this.top };
      },
    };
    /** Advances the clock by `ms` and runs the pending frame. */
    const step = (ms: number) => {
      t += ms;
      const cb = next;
      next = null;
      cb?.();
    };
    return { clock, target, listeners, el: el as typeof el & Element, step, pending: () => next !== null };
  }

  it('brings the element back whenever content above pushes it down, until it stays put', () => {
    const s = setup();
    holdInView(s.el, { clock: s.clock, target: s.target, quietMs: 1000 });
    expect(s.el.jumps).toBe(1);
    s.step(16);
    expect(s.el.jumps).toBe(1);
    s.el.top = 774; // a card loaded above it
    s.step(16);
    expect(s.el.jumps).toBe(2);
    expect(s.el.top).toBe(350);
    s.step(900);
    expect(s.pending()).toBe(true);
    expect(holdingInView()).toBe(true); // the phone chrome ignores the hold's scrolls (VM-1682)
    s.step(200); // quiet for 1100 ms: done
    expect(s.pending()).toBe(false);
    expect(holdingInView()).toBe(false);
    expect(s.listeners.size).toBe(0);
  });

  it('jumps again when the page gets longer: content below makes room for the last section (VM-2675)', () => {
    const s = setup();
    const main = { scrollHeight: 900 };
    const el = Object.assign(s.el, { closest: () => main });
    holdInView(el as unknown as Element, { block: 'start', clock: s.clock, target: s.target, quietMs: 1000 });
    s.step(16);
    expect(s.el.jumps).toBe(1);
    main.scrollHeight = 1400;
    s.step(16);
    expect(s.el.jumps).toBe(2);
    s.step(16);
    expect(s.el.jumps).toBe(2);
    s.step(1000);
    expect(s.pending()).toBe(false);
  });

  it('ends as soon as the owner takes over, when it is released, or at the cap', () => {
    const owner = setup();
    holdInView(owner.el, { clock: owner.clock, target: owner.target });
    expect(holdingInView()).toBe(true);
    expect([...owner.listeners.keys()]).toEqual(['wheel', 'touchstart', 'pointerdown', 'keydown']);
    owner.listeners.get('wheel')!();
    owner.el.top = 774;
    owner.step(16);
    expect(owner.el.jumps).toBe(1);
    expect(owner.listeners.size).toBe(0);
    expect(holdingInView()).toBe(false);

    const released = setup();
    const release = holdInView(released.el, { clock: released.clock, target: released.target });
    release();
    release(); // a second release counts once
    expect(released.pending()).toBe(false);
    expect(holdingInView()).toBe(false);

    const capped = setup();
    holdInView(capped.el, { clock: capped.clock, target: capped.target, quietMs: 1000, maxMs: 3000 });
    for (let i = 0; i < 10; i++) {
      capped.el.top = 774; // keeps moving
      capped.step(500);
    }
    expect(capped.el.jumps).toBe(6); // the first jump + five follow-ups within 3 s
    expect(capped.pending()).toBe(false);
    expect(holdingInView()).toBe(false);
  });
});
