/**
 * A box as tall as the room left in the window: the run page's transcript (VM-937), the Workbench's terminal and browser
 * (VM-2809).
 */
import { useLayoutEffect, useState, type RefObject } from 'react';

/** The lowest height a fitted box gets (VM-937): below it the page scrolls instead. */
export const FIT_MIN_PX = 160;

/**
 * The height that lets a fitted box end where its column's following content (the run page's composer) still fits
 * above the bottom of the scroll area at its top position (VM-937): the scroller's visible height minus the box's
 * offset in it, what follows the box in `column` and the scroller's bottom padding. At least {@link FIT_MIN_PX}.
 */
export function fitHeight(m: {
  /** Visible height of the scroller (`clientHeight`). */
  viewport: number;
  /** The box's top in the scroller's content (independent of the scroll position). */
  top: number;
  /** Height of what follows the box in its column. */
  below: number;
  /** The scroller's bottom padding (the phone's bottom-nav strip). */
  padBottom: number;
}): number {
  return Math.max(FIT_MIN_PX, Math.floor(m.viewport - m.top - m.below - m.padBottom));
}

/**
 * Keeps a fitted box (VM-937) as tall as {@link fitHeight} allows: measured against its scroll ancestor and its
 * column (`[data-fit-column]`), again whenever either resizes. Null while not fitted or not measured yet. On a phone
 * (VM-1632) the box takes that height even when its rows are fewer, so the composer sits at the bottom of the screen.
 */
export function useFitHeight(
  ref: RefObject<HTMLDivElement | null>,
  on: boolean,
): { px: number; phone: boolean } | null {
  const [height, setHeight] = useState<{ px: number; phone: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const scroller = el.parentElement?.closest<HTMLElement>('#main') ?? null;
    const column = el.closest<HTMLElement>('[data-fit-column]');
    const phone = matchMedia('(max-width: 767.98px)');
    const measure = () => {
      const box = el.getBoundingClientRect();
      const viewport = scroller ? scroller.clientHeight : window.innerHeight;
      const top = scroller ? box.top - scroller.getBoundingClientRect().top + scroller.scrollTop : box.top + scrollY;
      const below = column ? Math.max(0, column.getBoundingClientRect().bottom - box.bottom) : 0;
      const padBottom = scroller ? parseFloat(getComputedStyle(scroller).paddingBottom) || 0 : 0;
      const px = fitHeight({ viewport, top, below, padBottom });
      setHeight((h) => (h?.px === px && h.phone === phone.matches ? h : { px, phone: phone.matches }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const t of [scroller, scroller?.firstElementChild, column]) if (t) ro.observe(t);
    addEventListener('resize', measure);
    phone.addEventListener('change', measure);
    return () => {
      phone.removeEventListener('change', measure);
      ro.disconnect();
      removeEventListener('resize', measure);
    };
  }, [ref, on]);
  return on ? height : null;
}
