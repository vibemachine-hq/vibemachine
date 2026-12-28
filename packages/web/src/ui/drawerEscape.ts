/**
 * Escape of a side drawer (VM-3097): it closes the dialog or menu on top first, and the drawer only when there is none.
 *
 * What is on top is looked up in the capture phase: a dialog's own listener may run before the drawer's in the bubble
 * phase (the drawer re-rendered since, e.g. the window crossed the phone width) and have the dialog gone from the page
 * already (VM-2535). The drawer closes in the bubble phase, so a popover that stops the key keeps it.
 */
import { useEffect, useRef } from 'react';

export const OVER_DRAWER = '[role="dialog"], [role="menu"]';

type KeyTarget = Pick<Window, 'addEventListener' | 'removeEventListener'>;

/** Calls `close` on an Escape pressed while nothing is `covered`; returns the undo. */
export function listenEscape(target: KeyTarget, covered: () => boolean, close: () => void): () => void {
  let free = false;
  const look = (e: KeyboardEvent) => {
    free = e.key === 'Escape' && !covered();
  };
  const act = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && free) close();
  };
  target.addEventListener('keydown', look, true);
  target.addEventListener('keydown', act);
  return () => {
    target.removeEventListener('keydown', look, true);
    target.removeEventListener('keydown', act);
  };
}

/** `over`: what counts as on top (a drawer that is a `role="dialog"` itself must not match). */
export function useDrawerEscape(onClose: () => void, over = OVER_DRAWER): void {
  // Registered once: a render between the two phases must not lose what the first one saw.
  const latest = useRef(onClose);
  useEffect(() => {
    latest.current = onClose;
  });
  useEffect(
    () =>
      listenEscape(
        window,
        () => !!document.querySelector(over),
        () => latest.current(),
      ),
    [over],
  );
}
