/**
 * Windowed list for long transcripts (task 65): only the rows near the viewport are mounted; rows above and below are
 * spacers sized from measured heights (ResizeObserver) or estimates. It scrolls with its nearest scrolling ancestor
 * (the shell's `main`, or the window), so the page scrolls naturally on a phone. `follow` keeps the view pinned to the
 * end while new rows arrive, until the user scrolls up; `JumpToLatest` brings it back.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { attachIntent, StickToBottom } from '../ui/stick-bottom.js';

/** Rows rendered before the first measurement (server render, tests). */
export const INITIAL_ROWS = 40;
/** Extra pixels rendered above and below the viewport. */
const OVERSCAN = 900;
/** Distance from the end that still counts as "at the end". */
const NEAR_END = 96;

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

type Scroller = HTMLElement | Window;

function scrollParent(el: HTMLElement | null): Scroller {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
    if (oy === 'auto' || oy === 'scroll') return p;
  }
  return window;
}

function metrics(s: Scroller): { top: number; height: number; scrollHeight: number } {
  if (s instanceof Window) {
    const d = document.documentElement;
    return { top: window.scrollY, height: window.innerHeight, scrollHeight: d.scrollHeight };
  }
  return { top: s.scrollTop, height: s.clientHeight, scrollHeight: s.scrollHeight };
}

/** The scroller shows its very end (half a pixel of rounding allowed). */
export function atScrollEnd(m: { top: number; height: number; scrollHeight: number }): boolean {
  return m.top + m.height >= m.scrollHeight - 0.5;
}

function scrollToY(s: Scroller, y: number): void {
  if (s instanceof Window) window.scrollTo({ top: y });
  else s.scrollTop = y;
}

/** First index whose row ends below `y` (offsets has count + 1 entries). */
export function findIndex(offsets: readonly number[], y: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1]! <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The window event that asks the windowed lists to bring a row into view by its key ({@link revealRow}). */
export const REVEAL_ROW = 'vibem:reveal-row';

/**
 * Brings the row `key` into view in whichever windowed list has it, mounting it first (task VM-1363: the chat's requests
 * panel jumps to a card far up a long transcript). Rows already mounted are just scrolled to.
 */
export function revealRow(key: string): void {
  window.dispatchEvent(new CustomEvent<string>(REVEAL_ROW, { detail: key }));
}

export interface VirtualListProps {
  count: number;
  keyOf: (i: number) => string;
  estimate: (i: number) => number;
  render: (i: number) => ReactNode;
  /** Pin to the end while new rows arrive (live runs); starts at the end. */
  follow: boolean;
  /** Gap between rows (px), part of each row's measured height. */
  gap?: number;
  /** Rendered over the list's bottom edge when the view is not at the end. */
  jumpLabel?: string;
}

/**
 * Where to scroll after rows above the viewport changed height by `shift` px, keeping the visible rows still; null =
 * stay. Rows above shrank while the view is at the end: the browser has already clamped the scroll position, and
 * shifting it again opened a chat ~one screen short of its newest message (task 538).
 */
export function shiftedTop(m: { top: number; height: number; scrollHeight: number }, shift: number): number | null {
  if (shift === 0) return null;
  if (shift < 0 && m.top + m.height >= m.scrollHeight - 1) return null;
  return Math.max(0, m.top + shift);
}

export function VirtualList({ count, keyOf, estimate, render, follow, gap = 8, jumpLabel }: VirtualListProps) {
  const list = useRef<HTMLDivElement>(null);
  const scroller = useRef<Scroller | null>(null);
  const heights = useRef(new Map<string, number>());
  const [version, setVersion] = useState(0);
  const [range, setRange] = useState<[number, number]>(() =>
    follow ? [Math.max(0, count - INITIAL_ROWS), count] : [0, Math.min(count, INITIAL_ROWS)],
  );
  // Pinned by intent (task VM-114): upward gestures unpin at once, the very end or "Jump to latest" re-pins.
  const stick = useRef(new StickToBottom(follow));
  const [atEnd, setAtEnd] = useState(true);

  const offsets = useMemo(() => {
    void version;
    const o = new Array<number>(count + 1);
    o[0] = 0;
    for (let i = 0; i < count; i++) o[i + 1] = o[i]! + (heights.current.get(keyOf(i)) ?? estimate(i) + gap);
    return o;
  }, [count, keyOf, estimate, gap, version]);
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const estimateRef = useRef(estimate);
  estimateRef.current = estimate;
  /** key → index of the mounted rows. */
  const mounted = useRef(new Map<string, number>());
  const keyOfRef = useRef(keyOf);
  keyOfRef.current = keyOf;

  /** Recomputes the mounted range from the scroll position. */
  const update = useCallback(() => {
    const el = list.current;
    const s = scroller.current;
    if (!el || !s) return;
    const m = metrics(s);
    const listTop =
      s instanceof Window
        ? el.getBoundingClientRect().top + window.scrollY
        : el.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop;
    const o = offsetsRef.current;
    const n = o.length - 1;
    const top = m.top - listTop - OVERSCAN;
    const bottom = m.top - listTop + m.height + OVERSCAN;
    const start = Math.max(0, findIndex(o, Math.max(0, top)));
    const end = Math.min(n, findIndex(o, Math.max(0, bottom)) + 1);
    setRange((r) => (r[0] === start && r[1] === end ? r : [start, end]));
    // At the end when the scroller is, or when the list's last row is in view (a page scroller on phones has the
    // composer below the list, so its end is never reached while reading the last turn — task 437).
    const end2 = m.top + m.height >= m.scrollHeight - NEAR_END || listTop + o[n]! <= m.top + m.height + NEAR_END;
    setAtEnd(end2);
    return end2;
  }, []);

  const toEnd = useCallback(() => {
    const s = scroller.current;
    if (!s) return;
    stick.current.expectScroll();
    scrollToY(s, metrics(s).scrollHeight);
  }, []);

  useEffect(() => {
    const s = scrollParent(list.current);
    scroller.current = s;
    const onScroll = () => {
      update();
      if (follow) stick.current.scroll(metrics(s));
      else stick.current.pinned = false;
    };
    s.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    const offIntent = attachIntent(s, stick.current);
    // The scroller itself got shorter (VM-1882): the run page's fitted box shrinks when content above or below it
    // arrives late (header facts, the node line, the composer's hint). Its scrollTop stays, so no scroll event fires
    // and the newest rows end up under its bottom edge: follow the end again while pinned.
    const resized =
      s instanceof Window || typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (stick.current.canFollow() && !atScrollEnd(metrics(s))) toEnd();
            update();
          });
    resized?.observe(s as HTMLElement);
    update();
    if (stick.current.canFollow()) toEnd();
    return () => {
      s.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      resized?.disconnect();
      offIntent();
    };
  }, [update, toEnd, follow]);

  // A row asked for by key (VM-1363): scroll to its offset (a third down the view) so it mounts; that unpins the end.
  useEffect(() => {
    const onReveal = (e: Event) => {
      const key = (e as CustomEvent<string>).detail;
      const el = list.current;
      const s = scroller.current;
      const o = offsetsRef.current;
      if (!el || !s) return;
      let i = -1;
      for (let j = 0; j < o.length - 1; j++) {
        if (keyOfRef.current(j) === key) {
          i = j;
          break;
        }
      }
      if (i < 0) return;
      const listTop =
        s instanceof Window
          ? el.getBoundingClientRect().top + window.scrollY
          : el.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop;
      stick.current.pinned = false;
      stick.current.expectScroll();
      scrollToY(s, Math.max(0, listTop + o[i]! - metrics(s).height / 3));
      update();
    };
    window.addEventListener(REVEAL_ROW, onReveal);
    return () => window.removeEventListener(REVEAL_ROW, onReveal);
  }, [update]);

  // New rows or new measurements: recompute the range; stay at the end while pinned.
  useIsoLayoutEffect(() => {
    if (stick.current.canFollow()) toEnd();
    update();
  }, [count, version, update, toEnd]);

  // Measure mounted rows.
  const observer = useRef<ResizeObserver | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    observer.current = new ResizeObserver((entries) => {
      let changed = false;
      let shift = 0;
      const s = scroller.current;
      const viewTop = !s || s instanceof Window ? 0 : s.getBoundingClientRect().top;
      for (const e of entries) {
        const el = e.target as HTMLElement;
        const key = el.dataset.vkey;
        // Unmounted rows report 0 × 0 once: keep their last real height.
        if (!key || !el.isConnected) continue;
        const rect = el.getBoundingClientRect();
        const h = Math.round(rect.height);
        const idx = mounted.current.get(key);
        const old = heights.current.get(key) ?? (idx !== undefined ? estimateRef.current(idx) + gap : undefined);
        if (heights.current.get(key) !== h) {
          heights.current.set(key, h);
          changed = true;
          // A row above the viewport changed size (first measurement while scrolling up): keep the view still.
          if (old !== undefined && rect.bottom <= viewTop) shift += h - old;
        }
      }
      if (shift && s && !stick.current.pinned) {
        const to = shiftedTop(metrics(s), shift);
        if (to !== null) {
          stick.current.expectScroll();
          scrollToY(s, to);
        }
      }
      if (changed && !pending.current) {
        pending.current = true;
        requestAnimationFrame(() => {
          pending.current = false;
          setVersion((v) => v + 1);
        });
      }
    });
    return () => observer.current?.disconnect();
  }, [gap]);

  const measure = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const ro = observer.current;
    ro?.observe(el);
    return () => ro?.unobserve(el);
  }, []);

  const [start, end] = [Math.min(range[0], count), Math.min(range[1], count)];
  const rows: ReactNode[] = [];
  mounted.current.clear();
  for (let i = start; i < end; i++) {
    const key = keyOf(i);
    mounted.current.set(key, i);
    rows.push(
      <div key={key} data-vkey={key} ref={measure} style={{ paddingBottom: gap }}>
        {render(i)}
      </div>,
    );
  }
  return (
    <div ref={list} className="relative" style={{ overflowAnchor: 'none' }}>
      <div style={{ height: offsets[start] }} aria-hidden="true" />
      {rows}
      <div style={{ height: (offsets[count] ?? 0) - (offsets[end] ?? 0) }} aria-hidden="true" />
      {jumpLabel && !atEnd && count > 0 ? (
        <div className="pointer-events-none sticky bottom-3 flex justify-center">
          <button
            type="button"
            onClick={() => {
              // Stay at the end while the rows there get measured; a scroll by the user unpins.
              stick.current.pin();
              toEnd();
            }}
            className="pointer-events-auto h-9 rounded-full border border-bd bg-s2 px-4 text-[12px] font-semibold text-tx shadow-lg hover:bg-s3 max-md:h-11"
          >
            {jumpLabel}
          </button>
        </div>
      ) : null}
    </div>
  );
}
