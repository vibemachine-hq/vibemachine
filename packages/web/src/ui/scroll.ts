import { useEffect, useRef } from 'react';

/**
 * Horizontally scrolling tab rows (phones): keeps the active item (`[aria-current="page"]`) in view whenever `key`
 * changes — horizontally only, the page never jumps vertically (task 347).
 */
export function useActiveInView<T extends HTMLElement>(key: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const row = ref.current;
    const el = row?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!row || !el) return;
    const r = row.getBoundingClientRect();
    const e = el.getBoundingClientRect();
    if (e.left < r.left || e.right > r.right) row.scrollLeft += e.left - r.left - 24;
  }, [key]);
  return ref;
}
