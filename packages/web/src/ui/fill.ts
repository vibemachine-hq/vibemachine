import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Height that makes an element end at the bottom of the page's main area (`#main`), so the page itself does not
 * scroll and the element's parts scroll on their own (the Board, task VM-73). Measured from the element's offset in
 * main's content and main's bottom padding; re-measured when main or content around it (siblings of the element and of its
 * ancestors up to main) changes size. Null until measured or when less than `min` px remain (then the page scrolls).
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
    // Content above the element moves its top: its siblings (lanes, toolbar, notes) and the siblings of every
    // ancestor up to main — e.g. the project header gaining a "node … unreachable" line once the node list arrives
    // (VM-753), which left the board 17 px too tall on a phone.
    for (let node: HTMLElement | null = el; node && node !== main; node = node.parentElement) {
      const parent: HTMLElement | null = node.parentElement;
      if (!parent) break;
      for (const sib of parent.children) if (sib !== node) ro.observe(sib);
    }
    return () => ro.disconnect();
  }, [min]);
  return { ref, height };
}
