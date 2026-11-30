import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Height that makes an element end at the bottom of the page's main area (`#main`), so the page itself does not
 * scroll and the element's parts scroll on their own (the Board, task VM-73). Measured from the element's offset in
 * main's content and main's bottom padding; re-measured when main or the element's parent changes size (content
 * above it grows or shrinks). Null until measured or when less than `min` px remain (then the page scrolls).
 */
export function useFillHeight<T extends HTMLElement>(min = 240) {
  const ref = useRef<T | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const main = typeof document === 'undefined' ? null : document.getElementById('main');
    if (!el || !main) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
      const pad = parseFloat(getComputedStyle(main).paddingBottom) || 0;
      const h = Math.floor(main.clientHeight - top - pad);
      setHeight(h >= min ? h : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(main);
    // Content above the element (lanes, toolbar, notes) moves its top.
    if (el.parentElement) for (const sib of el.parentElement.children) if (sib !== el) ro.observe(sib);
    return () => ro.disconnect();
  }, [min]);
  return { ref, height };
}
