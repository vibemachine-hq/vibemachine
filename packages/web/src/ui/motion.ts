/**
 * Section switch motion (VM-1776): when a project page changes section, the new content fades in, the tab row's
 * underline slides from the old tab to the new one and the phone bar's section name rises in. Web Animations on the
 * existing elements (no wrapper, so the pages' flex and fill layouts stay as they are; opacity and a short transform
 * on small elements only, nothing that would become a containing block for fixed descendants). Every animation is
 * skipped under `prefers-reduced-motion: reduce`.
 */
import { useLayoutEffect, useRef } from 'react';

/** Duration of a section switch animation (DESIGN: short and subtle). */
export const SWITCH_MS = 180;
const EASE = 'cubic-bezier(0.2, 0, 0, 1)';

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function canAnimate(el: Element | null | undefined): el is HTMLElement {
  return !!el && typeof (el as HTMLElement).animate === 'function' && !prefersReducedMotion();
}

/** Fades the elements in (content of a newly opened section). Opacity only: no layout shift, no containing block. */
export function fadeIn(els: readonly Element[]): void {
  for (const el of els) {
    if (canAnimate(el)) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SWITCH_MS, easing: EASE });
  }
}

/** Raises a small label in (the phone bar's section name). */
export function riseIn(el: Element | null | undefined): void {
  if (!canAnimate(el)) return;
  el.animate(
    [
      { opacity: 0, transform: 'translateY(4px)' },
      { opacity: 1, transform: 'none' },
    ],
    { duration: SWITCH_MS, easing: EASE },
  );
}

/** Where an indicator sits in its scrolling row: left edge in the row's content (scroll included) and width. */
export interface IndicatorBox {
  left: number;
  width: number;
}

export function indicatorBox(el: HTMLElement, row: HTMLElement): IndicatorBox {
  const r = el.getBoundingClientRect();
  return { left: r.left - row.getBoundingClientRect().left + row.scrollLeft, width: r.width };
}

/** The transform that puts an indicator at `to` where it was at `from` (FLIP's "invert" step). */
export function slideFrom(from: IndicatorBox, to: IndicatorBox): string | null {
  if (!to.width || (from.left === to.left && from.width === to.width)) return null;
  return `translateX(${Math.round(from.left - to.left)}px) scaleX(${(from.width / to.width).toFixed(4)})`;
}

/** Slides the indicator from the previous tab's box to where it is now. */
export function slideIndicator(el: HTMLElement | null | undefined, from: IndicatorBox | null, row: HTMLElement): void {
  if (!from || !canAnimate(el)) return;
  const t = slideFrom(from, indicatorBox(el, row));
  if (!t) return;
  el.animate(
    [
      { transform: t, transformOrigin: 'left center' },
      { transform: 'none', transformOrigin: 'left center' },
    ],
    { duration: SWITCH_MS + 40, easing: EASE },
  );
}

/**
 * Opening another section starts it at the top (VM-1776): `#main` (the page's only scroll container) kept the old
 * section's offset, so the new one opened halfway down. Called on the click, before the navigation: sections that
 * scroll themselves on open (the Controller jumps to its last message) still do so after it.
 */
export function resetMainScroll(): void {
  const main = typeof document === 'undefined' ? null : document.getElementById('main');
  if (main && main.scrollTop) main.scrollTop = 0;
}

/**
 * Fades in what follows the returned marker element whenever `key` changes (not on the first render): render the
 * marker (`<span ref={…} hidden />`) right before the section's content.
 */
export function useSwitchFade<T extends HTMLElement>(key: string) {
  const ref = useRef<T>(null);
  const last = useRef(key);
  useLayoutEffect(() => {
    if (last.current === key) return;
    last.current = key;
    const els: Element[] = [];
    for (let el = ref.current?.nextElementSibling ?? null; el; el = el.nextElementSibling) els.push(el);
    fadeIn(els);
  }, [key]);
  return ref;
}
