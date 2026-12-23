import { useLayoutEffect, useRef, type RefObject, type UIEvent } from 'react';
import { followsEnd } from '../pages/LogCard.js';

/**
 * Keeps a scrolled log box at its end while `lines` grows (VM-2536): it opens at the newest line and follows it until
 * the reader scrolls up; back at the end it follows again.
 */
export function useFollowEnd<T extends HTMLElement>(
  lines: number,
): { ref: RefObject<T | null>; onScroll: (e: UIEvent<T>) => void } {
  const ref = useRef<T>(null);
  const state = useRef({ follow: true, top: 0 });
  useLayoutEffect(() => {
    if (!ref.current || !state.current.follow) return;
    ref.current.scrollTop = ref.current.scrollHeight;
    state.current.top = ref.current.scrollTop;
  }, [lines]);
  return {
    ref,
    onScroll: (e) => {
      state.current = { follow: followsEnd(state.current, e.currentTarget), top: e.currentTarget.scrollTop };
    },
  };
}
