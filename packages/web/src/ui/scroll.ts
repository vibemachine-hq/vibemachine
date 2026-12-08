import { useEffect, useRef } from 'react';

/**
 * The active item of a tab row: the current page's link, or a control that stands for it (`data-current-tab`, e.g.
 * the project tabs' More toggle while one of its tabs is current, VM-1258).
 */
export const ACTIVE_ITEM = '[aria-current="page"], [data-current-tab]';

/** Scrolls `row` sideways so its active item (`ACTIVE_ITEM`) is fully in view; never vertically. */
export function bringActiveIntoView(row: HTMLElement): void {
  const el = row.querySelector<HTMLElement>(ACTIVE_ITEM);
  if (!el) return;
  const r = row.getBoundingClientRect();
  const e = el.getBoundingClientRect();
  if (e.left < r.left || e.right > r.right) row.scrollLeft += e.left - r.left - 24;
}

/**
 * Horizontally scrolling tab rows: keeps the active item (`ACTIVE_ITEM`) in view whenever `key` changes —
 * horizontally only, the page never jumps vertically (task 347). Items that widen later (tab counts arriving, web
 * fonts loading, task VM-353) bring it back into view too, until the owner scrolls the row by hand.
 */
export function useActiveInView<T extends HTMLElement>(key: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const row = ref.current;
    if (!row) return;
    bringActiveIntoView(row);
    // A manual scroll of the row ends the follow-up: the owner's position wins.
    let manual = false;
    const onManual = () => {
      manual = true;
    };
    row.addEventListener('wheel', onManual, { passive: true });
    row.addEventListener('touchstart', onManual, { passive: true });
    row.addEventListener('pointerdown', onManual, { passive: true });
    const follow = () => {
      if (!manual) bringActiveIntoView(row);
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(follow);
    if (observer) {
      observer.observe(row);
      for (const child of Array.from(row.children)) observer.observe(child);
    }
    let live = true;
    void document.fonts?.ready.then(() => live && follow());
    return () => {
      live = false;
      observer?.disconnect();
      row.removeEventListener('wheel', onManual);
      row.removeEventListener('touchstart', onManual);
      row.removeEventListener('pointerdown', onManual);
    };
  }, [key]);
  return ref;
}
