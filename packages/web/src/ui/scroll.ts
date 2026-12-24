import { useEffect, useRef } from 'react';

/**
 * The active item of a tab row: the current page's link, or a control that stands for it (`data-current-tab`, e.g.
 * the project tabs' More toggle while one of its tabs is current, VM-1258).
 */
export const ACTIVE_ITEM = '[aria-current="page"], [data-current-tab]';

/** Scrolls `row` sideways so its active item is fully in view; never vertically. */
export function bringActiveIntoView(row: HTMLElement, active: string = ACTIVE_ITEM): void {
  const el = row.querySelector<HTMLElement>(active);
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

/** Events that mean the owner took over the page: a hold (`holdInView`) ends on the first of them. */
const TAKE_OVER = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/** Holds (`holdInView`) running now. */
let holds = 0;

/**
 * Whether a `holdInView` is scrolling the page right now: its scrolls are the page's, not the owner's, so the phone
 * chrome must not follow them (VM-1682: hiding the chrome grew `#main`, the hold re-centred upwards, the chrome came
 * back, and the two flapped until the hold's cap).
 */
export function holdingInView(): boolean {
  return holds > 0;
}

/** Frames and time for `holdInView`; tests pass their own. */
export interface HoldClock {
  frame(cb: () => void): number;
  cancel(id: number): void;
  now(): number;
}

const BROWSER_CLOCK: HoldClock = {
  frame: (cb) => requestAnimationFrame(cb),
  cancel: (id) => cancelAnimationFrame(id),
  now: () => performance.now(),
};

/** Flashes the element a link jumped to; again on a repeated jump. */
export function flash(el: Element): void {
  el.classList.remove('vm-flash');
  void (el as HTMLElement).offsetWidth; // restart the animation
  el.classList.add('vm-flash');
}

/**
 * Scrolls `el` into view and keeps it there while the page settles (VM-1374): cards and hints that load above it
 * after the jump (a `?setting=` link opens a long page whose groups arrive one by one) would push it off screen, and
 * the jump looked lost. Every frame the element moved, it is brought back; so it is when the page (`<main>`) got longer
 * or shorter: content that loads below makes the room a jump to the last section lacked (VM-2675). The hold ends once
 * all has stayed put for
 * `quietMs`, after `maxMs`, when it leaves the page, or as soon as the owner scrolls, clicks, touches or types.
 * Returns a function that ends it early (an effect's cleanup).
 */
export function holdInView(
  el: Element,
  {
    block = 'center',
    quietMs = 1500,
    maxMs = 10_000,
    clock = BROWSER_CLOCK,
    target = typeof window === 'undefined' ? undefined : window,
  }: {
    block?: ScrollLogicalPosition;
    quietMs?: number;
    maxMs?: number;
    clock?: HoldClock;
    target?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  } = {},
): () => void {
  holds += 1;
  el.scrollIntoView?.({ block });
  const start = clock.now();
  const page = el.closest?.('main');
  let length = page?.scrollHeight;
  let top = el.getBoundingClientRect().top;
  let movedAt = start;
  let frame = 0;
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    holds -= 1;
    clock.cancel(frame);
    for (const e of TAKE_OVER) target?.removeEventListener(e, stop, true);
  };
  for (const e of TAKE_OVER) target?.addEventListener(e, stop, { capture: true, passive: true });
  const tick = () => {
    if (done) return;
    const now = clock.now();
    if (!el.isConnected || now - start >= maxMs || now - movedAt >= quietMs) return stop();
    if (Math.abs(el.getBoundingClientRect().top - top) > 1 || page?.scrollHeight !== length) {
      length = page?.scrollHeight;
      el.scrollIntoView?.({ block });
      top = el.getBoundingClientRect().top;
      movedAt = now;
    }
    frame = clock.frame(tick);
  };
  frame = clock.frame(tick);
  return stop;
}
