import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { LONG_PRESS_MS, TOUCH_SLOP } from './dnd.js';

/**
 * A touch long press on a row (tasks VM-47, VM-2825), and the click that follows it, which the caller swallows. Moving
 * the finger first (scrolling) cancels it. `onLong` gets the place and the row's element.
 */
export function useLongPress<T>(onLong: (item: T, x: number, y: number, el: HTMLElement) => void) {
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cancel = useCallback(() => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  return {
    bind: (item: T) => ({
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        fired.current = false;
        if (e.pointerType !== 'touch') return;
        cancel();
        const { clientX: x, clientY: y, currentTarget: el } = e;
        press.current = {
          x,
          y,
          timer: setTimeout(() => {
            press.current = null;
            fired.current = true;
            onLong(item, x, y, el);
          }, LONG_PRESS_MS + 100),
        };
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        const p = press.current;
        if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > TOUCH_SLOP) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
    }),
    /** The last touch was a long press: also keeps the browser's own long-press menu closed. */
    fired: () => fired.current,
    /** True (once) when the click belongs to a long press. */
    consumeClick: () => {
      const was = fired.current;
      fired.current = false;
      return was;
    },
  };
}
