import { useLayoutEffect, useRef, type RefObject, type UIEvent } from 'react';
import { followsEnd } from '../pages/LogCard.js';

/**
 * Keeps a scrolled log box at its end while `lines` grows (VM-2536): it opens at the newest line and follows it until
 * the reader scrolls up; back at the end it follows again. `lines` is anything that changes with the content: a count,
 * or the text itself where old lines fall away. Another `source` starts at its end again.
 */
export function useFollowEnd<T extends HTMLElement>(
  lines: number | string,
  source: number | string = '',
): { ref: RefObject<T | null>; onScroll: (e: UIEvent<T>) => void } {
  const ref = useRef<T>(null);
  const state = useRef({ follow: true, top: 0 });
  // The browser's scroll anchoring keeps the place of a reader who scrolled up while old lines fall away; at the end it
  // would move the box off the end instead (as in LogCard).
  const set = (follow: boolean, top: number) => {
    state.current = { follow, top };
    if (ref.current) ref.current.style.overflowAnchor = follow ? 'none' : 'auto';
  };
  useLayoutEffect(() => set(true, 0), [source]);
  useLayoutEffect(() => {
    if (!ref.current || !state.current.follow) return;
    ref.current.scrollTop = ref.current.scrollHeight;
    state.current.top = ref.current.scrollTop;
  }, [lines, source]);
  return {
    ref,
    onScroll: (e) => set(followsEnd(state.current, e.currentTarget), e.currentTarget.scrollTop),
  };
}
