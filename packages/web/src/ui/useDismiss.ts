import { useEffect, type RefObject } from 'react';
import { useBackCloses } from './backClose.js';

/** Closes a popover on Escape, on Back and on a pointer down outside `root` (dialogs opened from it are not "outside"). */
export function useDismiss(open: boolean, close: () => void, root: RefObject<HTMLElement | null>) {
  useBackCloses(open, close);
  useEffect(() => {
    if (!open) return;
    const onEvent = (e: Event) => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Escape') return;
      if (e.type === 'pointerdown' && root.current?.contains(e.target as Node)) return;
      close();
    };
    window.addEventListener('pointerdown', onEvent);
    window.addEventListener('keydown', onEvent);
    return () => {
      window.removeEventListener('pointerdown', onEvent);
      window.removeEventListener('keydown', onEvent);
    };
    // `close` is recreated every render; the listeners only follow `open`.
  }, [open]);
}
