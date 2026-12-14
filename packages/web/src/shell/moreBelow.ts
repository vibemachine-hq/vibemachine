/**
 * "More below" for the sidebar's scrolling nav list (VM-1944): the list hides its scrollbar, so on a short screen
 * (a 768 px tall tablet with the collapsed rail) the pinned projects at its end sat under the footer with nothing
 * showing that the list scrolls. The hook tells whether content is hidden below the fold and scrolls to the end.
 */
import { useCallback, useRef, useState } from 'react';

/** Hidden content below the visible part, with a pixel of slack for fractional layout. */
export function hasMoreBelow(box: { scrollTop: number; clientHeight: number; scrollHeight: number }): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight > 1;
}

export function useMoreBelow<T extends HTMLElement>(): {
  ref: (el: T | null) => void;
  more: boolean;
  scrollToEnd: () => void;
} {
  const [more, setMore] = useState(false);
  const el = useRef<T | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const ref = useCallback((node: T | null) => {
    stop.current?.();
    stop.current = null;
    el.current = node;
    if (!node) return;
    const update = () => setMore(hasMoreBelow(node));
    update();
    node.addEventListener('scroll', update, { passive: true });
    // The list's own size (window resize) and its content (projects and pins arrive after the nav entries).
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    ro?.observe(node);
    const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(update);
    mo?.observe(node, { childList: true, subtree: true });
    stop.current = () => {
      node.removeEventListener('scroll', update);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, []);
  const scrollToEnd = useCallback(() => {
    const node = el.current;
    node?.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
  }, []);
  return { ref, more, scrollToEnd };
}
