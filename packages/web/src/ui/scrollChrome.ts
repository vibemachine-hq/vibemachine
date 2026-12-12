/**
 * Collapse on scroll (design VM-1598 §1, task VM-1627): in the phone frame, scrolling `#main` down hides the top bar
 * and the status strip; scrolling up brings them back, like a mobile browser's URL bar. Pages read the state from
 * `data-chrome="hidden"` on `#main` (a page toolbar can hide with it); their one sticky line stays.
 */
import { useEffect, useState } from 'react';
import { holdingInView } from './scroll.js';

/** Below this scroll position the chrome always shows (the top of the page). */
export const CHROME_TOP_PX = 56;
/** A smaller move is jitter (a finger resting, momentum ending), not a direction. */
export const CHROME_JITTER_PX = 6;

/**
 * The next hidden state after `#main` scrolled from `last` to `top` (`max` = the largest scroll position): hidden after
 * a move down past the top area, shown after a move up, at the top, or when the page cannot scroll; the overscroll
 * bounce at the bottom changes nothing.
 */
export function nextChromeHidden(hidden: boolean, last: number, top: number, max: number): boolean {
  if (max <= CHROME_TOP_PX || top <= CHROME_TOP_PX) return false;
  if (top >= max - 1 && last >= max - 1) return hidden;
  const d = top - last;
  if (Math.abs(d) < CHROME_JITTER_PX) return hidden;
  return d > 0;
}

/**
 * Whether the chrome is hidden: follows `#main`'s scrolling while `on` (the phone frame, no keyboard up); shown again
 * whenever `reset` changes (a new page).
 */
export function useScrollChrome(on: boolean, reset: unknown): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    setHidden(false);
    const main = typeof document === 'undefined' ? null : document.getElementById('main');
    if (!on || !main) return;
    let last = main.scrollTop;
    let state = false;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const top = main.scrollTop;
        // A hold keeping a deep-linked row in view scrolls the page itself: no direction, keep the state (VM-1682).
        if (holdingInView()) {
          last = top;
          return;
        }
        const next = nextChromeHidden(state, last, top, main.scrollHeight - main.clientHeight);
        // Jitter keeps the anchor, so slow scrolling still adds up to a direction.
        if (next !== state || Math.abs(top - last) >= CHROME_JITTER_PX) last = top;
        if (next !== state) {
          state = next;
          setHidden(next);
        }
      });
    };
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      main.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [on, reset]);
  return hidden;
}
