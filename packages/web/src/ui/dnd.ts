/**
 * Pointer drag & drop without a library (task 535): one hook for mouse, pen and touch. Mouse / pen drags start after a
 * few pixels of movement; touch drags start on a long press (moving earlier scrolls the page as usual). While dragging
 * a lifted preview follows the pointer, the drop zone under it (`[data-drop-zone="<id>"]`) and the insertion index
 * among its items (`[data-drag-item]`) are reported; beside the zones of a `[data-drop-area]` the nearest one counts
 * (VM-2723: the free space of a board column). Scroll containers under the pointer auto-scroll near their
 * edges. Escape cancels. A touch long press released without moving is a press, not a drop (`onPress`, VM-1629: it
 * opens the card's Move/Run sheet on phones).
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';

export interface DropHit {
  /** `data-drop-zone` of the zone under the pointer. */
  zone: string;
  /** Insertion index among the zone's items (the dragged item excluded). */
  index: number;
}

export interface DragState<T> {
  item: T;
  hit: DropHit | null;
  width: number;
  height: number;
}

export const DRAG_THRESHOLD = 5;
export const LONG_PRESS_MS = 350;
export const TOUCH_SLOP = 8;

/**
 * A touch drag that never left the spot it started from (within the touch slop) is a long press: released, it is
 * handed to `onPress` instead of dropping in place.
 */
export function isPress(touch: boolean, startX: number, startY: number, x: number, y: number): boolean {
  return touch && Math.hypot(x - startX, y - startY) <= TOUCH_SLOP;
}

/** Index at which an item dropped at `y` lands among items whose vertical midpoints are `mids` (top to bottom). */
export function insertionIndex(mids: readonly number[], y: number): number {
  const i = mids.findIndex((m) => y < m);
  return i < 0 ? mids.length : i;
}

/** The span (a zone's top and bottom) nearest to `y`, -1 without any; the upper one of two equally near. */
export function nearestSpan(spans: readonly { top: number; bottom: number }[], y: number): number {
  let best = -1;
  let least = Infinity;
  spans.forEach((s, i) => {
    const d = Math.max(s.top - y, y - s.bottom, 0);
    if (d < least) [best, least] = [i, d];
  });
  return best;
}

/** The drop zone at a point: the one under it, else the nearest of the drop area under it. */
function zoneAt(under: Element | null, y: number): HTMLElement | null {
  const zone = under?.closest<HTMLElement>('[data-drop-zone]');
  if (zone) return zone;
  const zones = [...(under?.closest('[data-drop-area]')?.querySelectorAll<HTMLElement>('[data-drop-zone]') ?? [])];
  return (
    zones[
      nearestSpan(
        zones.map((z) => z.getBoundingClientRect()),
        y,
      )
    ] ?? null
  );
}

/**
 * Auto-scroll step (px per frame) for a pointer at `pos` inside `[start, end]`: negative near `start`, positive near
 * `end`, faster closer to the edge; 0 in the middle.
 */
export function edgeSpeed(pos: number, start: number, end: number, edge = 48, max = 16): number {
  const e = Math.min(edge, (end - start) / 3);
  if (e <= 0) return 0;
  if (pos < start + e) return -Math.ceil((max * Math.min(e, start + e - pos)) / e);
  if (pos > end - e) return Math.ceil((max * Math.min(e, pos - (end - e))) / e);
  return 0;
}

/**
 * While `active()`, the finger that went down on `target` does not scroll the page (non-passive, so preventDefault
 * works). It listens on the touched element itself: a touch keeps that element as its target, and once a list takes the
 * dragged row out of the document its touch events no longer reach window (VM-2598). Returns the cleanup.
 */
export function holdTouch(target: EventTarget, active: () => boolean): () => void {
  const onTouchMove = (ev: Event) => {
    if (active() && ev.cancelable) ev.preventDefault();
  };
  target.addEventListener('touchmove', onTouchMove, { passive: false });
  return () => target.removeEventListener('touchmove', onTouchMove);
}

/** Nested controls inside a draggable element keep their own behaviour (no drag starts on them). */
const NO_DRAG = 'button, a, input, select, textarea, [role="menu"], [data-no-drag]';

interface Session<T> {
  item: T;
  id: string;
  /** The drop zone the item was in. */
  zone: HTMLElement | null;
  pointerId: number;
  touch: boolean;
  startX: number;
  startY: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  active: boolean;
  hit: DropHit | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  raf: number;
  cleanup: () => void;
}

export interface PointerDrag<T> {
  drag: DragState<T> | null;
  /** Spread on the draggable element; `id` must match its `data-drag-item`. */
  bind: (item: T, id: string) => { onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void };
  /** True once right after a drag ended: the click that follows the pointerup must not open the card. */
  consumeClick: () => boolean;
  /** Attach to the fixed-position preview element the caller renders while `drag` is set. */
  previewRef: React.RefObject<HTMLDivElement | null>;
}

function place(el: HTMLElement | null, s: Session<unknown>) {
  if (el) el.style.transform = `translate3d(${s.x - s.offsetX}px, ${s.y - s.offsetY}px, 0) rotate(1.5deg)`;
}

function scrollables(from: Element | null): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let el = from as HTMLElement | null; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    const y = /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
    const x = /(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
    if (x || y) out.push(el);
  }
  return out;
}

export function usePointerDrag<T>(
  onDrop: (item: T, hit: DropHit) => void,
  onPress?: (item: T) => void,
): PointerDrag<T> {
  const [drag, setDrag] = useState<DragState<T> | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const session = useRef<Session<T> | null>(null);
  const clickGuard = useRef(false);
  const dropRef = useRef(onDrop);
  const pressRef = useRef(onPress);
  useEffect(() => {
    dropRef.current = onDrop;
    pressRef.current = onPress;
  }, [onDrop, onPress]);

  const end = useCallback((commit: boolean) => {
    const s = session.current;
    if (!s) return;
    session.current = null;
    clearTimeout(s.timer);
    cancelAnimationFrame(s.raf);
    s.cleanup();
    if (!s.active) return;
    clickGuard.current = true;
    setTimeout(() => (clickGuard.current = false), 400);
    setDrag(null);
    if (commit && pressRef.current && isPress(s.touch, s.startX, s.startY, s.x, s.y)) pressRef.current(s.item);
    else if (commit && s.hit) dropRef.current(s.item, s.hit);
  }, []);

  const updateHit = useCallback((s: Session<T>) => {
    const zoneEl = zoneAt(document.elementFromPoint(s.x, s.y), s.y);
    let hit: DropHit | null = null;
    if (zoneEl?.dataset.dropZone) {
      const mids = [...zoneEl.querySelectorAll<HTMLElement>('[data-drag-item]')]
        .filter((el) => el.dataset.dragItem !== s.id)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return r.top + r.height / 2;
        });
      hit = { zone: zoneEl.dataset.dropZone, index: insertionIndex(mids, s.y) };
    }
    if (hit?.zone === s.hit?.zone && hit?.index === s.hit?.index) return;
    s.hit = hit;
    setDrag((d) => (d ? { ...d, hit } : d));
  }, []);

  const tick = useCallback(() => {
    const s = session.current;
    if (!s?.active) return;
    let moved = false;
    for (const el of scrollables(document.elementFromPoint(s.x, s.y))) {
      const r = el.getBoundingClientRect();
      const dy = edgeSpeed(s.y, Math.max(r.top, 0), Math.min(r.bottom, window.innerHeight));
      const dx = edgeSpeed(s.x, Math.max(r.left, 0), Math.min(r.right, window.innerWidth));
      if (dy && el.scrollHeight > el.clientHeight) {
        const before = el.scrollTop;
        el.scrollTop += dy;
        moved ||= el.scrollTop !== before;
      }
      if (dx && el.scrollWidth > el.clientWidth) {
        const before = el.scrollLeft;
        el.scrollLeft += dx;
        moved ||= el.scrollLeft !== before;
      }
    }
    if (moved) updateHit(s);
    s.raf = requestAnimationFrame(tick);
  }, [updateHit]);

  const activate = useCallback(
    (s: Session<T>) => {
      if (session.current !== s || s.active) return;
      s.active = true;
      if (s.touch) navigator.vibrate?.(10);
      // No text selection and a grabbing cursor anywhere while dragging.
      const body = document.body.style;
      const before = { userSelect: body.userSelect, cursor: body.cursor };
      body.userSelect = 'none';
      body.cursor = 'grabbing';
      document.getSelection()?.removeAllRanges();
      // Lists take the dragged row out: the zone keeps its height, so the last row's place still takes the drop
      // (VM-2598).
      const zone = s.zone?.style;
      const minHeight = zone?.minHeight ?? '';
      if (zone) zone.minHeight = `${s.zone!.getBoundingClientRect().height}px`;
      const cleanup = s.cleanup;
      s.cleanup = () => {
        cleanup();
        if (zone) zone.minHeight = minHeight;
        body.userSelect = before.userSelect;
        body.cursor = before.cursor;
      };
      setDrag({ item: s.item, hit: null, width: s.width, height: s.height });
      updateHit(s);
      s.raf = requestAnimationFrame(tick);
    },
    [tick, updateHit],
  );

  // The preview mounts with the drag: put it under the pointer before the first paint.
  useLayoutEffect(() => {
    if (drag && session.current) place(previewRef.current, session.current);
  }, [drag]);

  useEffect(() => () => end(false), [end]);

  const bind = useCallback(
    (item: T, id: string) => ({
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (e.button !== 0 || !e.isPrimary) return;
        const target = e.target as Element;
        const control = target.closest(NO_DRAG);
        if (control && control !== e.currentTarget && e.currentTarget.contains(control)) return;
        end(false);
        clickGuard.current = false;
        const rect = e.currentTarget.getBoundingClientRect();
        const s: Session<T> = {
          item,
          id,
          zone: e.currentTarget.closest<HTMLElement>('[data-drop-zone]'),
          pointerId: e.pointerId,
          touch: e.pointerType === 'touch',
          startX: e.clientX,
          startY: e.clientY,
          x: e.clientX,
          y: e.clientY,
          offsetX: e.clientX - rect.left,
          offsetY: e.clientY - rect.top,
          width: rect.width,
          height: rect.height,
          active: false,
          hit: null,
          timer: undefined,
          raf: 0,
          cleanup: () => {},
        };
        const onMove = (ev: PointerEvent) => {
          if (ev.pointerId !== s.pointerId) return;
          s.x = ev.clientX;
          s.y = ev.clientY;
          if (!s.active) {
            const dist = Math.hypot(s.x - s.startX, s.y - s.startY);
            if (s.touch) {
              if (dist > TOUCH_SLOP) end(false); // the finger scrolls
            } else if (dist > DRAG_THRESHOLD) activate(s);
            return;
          }
          ev.preventDefault();
          place(previewRef.current, s);
          updateHit(s);
        };
        const onUp = (ev: PointerEvent) => ev.pointerId === s.pointerId && end(true);
        const onCancel = (ev: PointerEvent) => ev.pointerId === s.pointerId && end(false);
        const onKey = (ev: KeyboardEvent) => {
          if (ev.key === 'Escape' && s.active) {
            ev.preventDefault();
            end(false);
          }
        };
        const onContext = (ev: Event) => s.touch && ev.preventDefault();
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKey);
        const freeTouch = holdTouch(target, () => s.active);
        window.addEventListener('contextmenu', onContext);
        s.cleanup = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          window.removeEventListener('keydown', onKey);
          freeTouch();
          window.removeEventListener('contextmenu', onContext);
        };
        session.current = s;
        if (s.touch) s.timer = setTimeout(() => activate(s), LONG_PRESS_MS);
      },
    }),
    [activate, end, updateHit],
  );

  const consumeClick = useCallback(() => {
    const was = clickGuard.current;
    clickGuard.current = false;
    return was;
  }, []);

  return { drag, bind, consumeClick, previewRef };
}
