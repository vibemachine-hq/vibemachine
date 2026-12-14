/**
 * Collapse on scroll (design VM-1598 §1, task VM-1627): in the phone frame, scrolling `#main` down hides the top bar
 * and the status strip; scrolling up brings them back, like a mobile browser's URL bar. Pages read the state from
 * `data-chrome="hidden"` on `#main` (a page toolbar can hide with it); their one sticky line stays.
 */
import { useEffect, useRef, useState } from 'react';
import { holdingInView } from './scroll.js';

/** Below this scroll position the chrome always shows (the top of the page). */
export const CHROME_TOP_PX = 56;
/** A smaller move is jitter (a finger resting, momentum ending), not a direction. */
export const CHROME_JITTER_PX = 6;
/** The chrome's slide (`duration-200` in the shell) plus a few frames: the scrolls it causes in this time are its own. */
export const CHROME_SETTLE_MS = 300;

/**
 * The next hidden state after `#main` scrolled from `last` to `top` (`max` = the largest scroll position, `chrome` =
 * the chrome's height): hidden after a move down past the top area, shown after a move up, at the top, or when the page
 * cannot scroll past the top area with the chrome hidden (hiding grows `#main` by the chrome's height: on a page only
 * a little taller than the screen the position would be pulled back into the top area, which shows the chrome again,
 * VM-1838); the overscroll bounce at the bottom changes nothing.
 */
export function nextChromeHidden(hidden: boolean, last: number, top: number, max: number, chrome = 0): boolean {
  const hiddenMax = hidden ? max : max - chrome;
  if (hiddenMax <= CHROME_TOP_PX || top <= CHROME_TOP_PX) return false;
  if (top >= max - 1 && last >= max - 1) return hidden;
  const d = top - last;
  if (Math.abs(d) < CHROME_JITTER_PX) return hidden;
  return d > 0;
}

/**
 * Follows `#main`'s scroll positions and tells the hidden state. After every change it ignores the scrolls of the next
 * `CHROME_SETTLE_MS` as a direction (VM-1838): the chrome's own slide resizes `#main`, which clamps or anchors the
 * scroll position; read as the owner's scroll, that move flipped the state back, and the two kept each other going (the
 * slide never ended). The position is still followed, so the next real scroll is measured from where the page is.
 */
export class ChromeFollower {
  hidden = false;
  private last: number;
  private settleUntil = -Infinity;

  constructor(
    top: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.last = top;
  }

  /** `#main` is at `top` now; returns whether the hidden state changed. */
  scrolled(top: number, max: number, chrome: number): boolean {
    // A hold keeping a deep-linked row in view scrolls the page itself: no direction, keep the state (VM-1682).
    if (holdingInView() || this.now() < this.settleUntil) {
      this.last = top;
      return false;
    }
    const next = nextChromeHidden(this.hidden, this.last, top, max, chrome);
    // Jitter keeps the anchor, so slow scrolling still adds up to a direction.
    if (next !== this.hidden || Math.abs(top - this.last) >= CHROME_JITTER_PX) this.last = top;
    if (next === this.hidden) return false;
    this.hidden = next;
    this.settleUntil = this.now() + CHROME_SETTLE_MS;
    return true;
  }
}

/**
 * Whether the chrome is hidden: follows `#main`'s scrolling while `on` (the phone frame, no keyboard up); shown again
 * whenever `reset` changes (a new page). `chrome` is the chrome's height now.
 */
export function useScrollChrome(on: boolean, reset: unknown, chrome = 0): boolean {
  const [hidden, setHidden] = useState(false);
  const height = useRef(chrome);
  height.current = chrome;
  useEffect(() => {
    setHidden(false);
    const main = typeof document === 'undefined' ? null : document.getElementById('main');
    if (!on || !main) return;
    const follower = new ChromeFollower(main.scrollTop);
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (follower.scrolled(main.scrollTop, main.scrollHeight - main.clientHeight, height.current)) {
          setHidden(follower.hidden);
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

/**
 * Whether the chrome's slide may animate now (VM-1838): for `CHROME_SETTLE_MS` after a change of `hidden` (longer than
 * the slide), never otherwise. A height change of the hidden chrome (a status line coming or going)
 * moves its margin at once, out of sight, instead of starting a new slide each time.
 */
export function useChromeSliding(hidden: boolean): boolean {
  const [sliding, setSliding] = useState(false);
  const [prev, setPrev] = useState(hidden);
  if (prev !== hidden) {
    // Adjusting state while rendering (React's pattern for a derived value): the slide starts in the same commit as
    // the margin change, so the transition applies to it.
    setPrev(hidden);
    setSliding(true);
  }
  useEffect(() => {
    if (!sliding) return;
    const t = setTimeout(() => setSliding(false), CHROME_SETTLE_MS);
    return () => clearTimeout(t);
  }, [sliding, hidden]);
  return sliding;
}
