// Tab rows keep their active item in view (VM-353); the project tabs' More toggle counts as one (VM-1258).
import { describe, expect, it } from 'vitest';
import { ACTIVE_ITEM, bringActiveIntoView } from './scroll.js';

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
