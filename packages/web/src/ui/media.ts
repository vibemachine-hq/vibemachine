import { useCallback, useSyncExternalStore } from 'react';

/** Phone layout breakpoint (DESIGN §3: below 768 px). */
export const PHONE_QUERY = '(max-width: 767px)';

/** Whether a media query matches, kept in sync on resize; false where there is no `matchMedia` (server render). */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const mq = globalThis.matchMedia?.(query);
      mq?.addEventListener('change', notify);
      return () => mq?.removeEventListener('change', notify);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => globalThis.matchMedia?.(query).matches ?? false,
    () => false,
  );
}

/**
 * The phone frame (design VM-1598, task VM-1625): below 768 px wide, and touch screens under 500 px tall (phones in
 * landscape). There the shell shows one 48 px top bar, and project pages put their name and section into it.
 */
export const FRAME_QUERY = '(max-width: 767px), (pointer: coarse) and (max-height: 499px)';

/**
 * A phone in landscape (task VM-1634): the phone frame on a wide but short touch screen. The board keeps its columns
 * side by side there, with the phone's compact cards and one toolbar row.
 */
export const LANDSCAPE_QUERY = '(min-width: 768px) and (pointer: coarse) and (max-height: 499px)';

/**
 * A window as low as a small laptop's (VM-2740): the sidebar's rows are 28 px there, so every entry and some projects
 * fit without scrolling. Mouse only: a finger needs the full rows.
 */
export const SHORT_QUERY = '(min-width: 768px) and (pointer: fine) and (max-height: 759px)';

/** Whether the phone frame applies (see {@link FRAME_QUERY}). */
export function usePhoneFrame(): boolean {
  return useMediaQuery(FRAME_QUERY);
}

/** Height a soft keyboard takes at least before the bottom nav steps aside (an URL bar is about 56 px). */
const KEYBOARD_MIN_PX = 150;

/**
 * Whether an on-screen keyboard is up (task VM-1625: the bottom nav hides meanwhile): the visual viewport is much
 * shorter than the layout viewport while a text field has the focus.
 */
export function keyboardUp(layoutHeight: number, visualHeight: number, editing: boolean): boolean {
  return editing && layoutHeight - visualHeight >= KEYBOARD_MIN_PX;
}

function editingNow(): boolean {
  const el = globalThis.document?.activeElement as HTMLElement | null | undefined;
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName !== 'INPUT') return false;
  const type = (el as HTMLInputElement).type;
  return !['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'image'].includes(type);
}

/** {@link keyboardUp} kept in sync with the visual viewport and the focus. */
export function useKeyboardUp(): boolean {
  const subscribe = useCallback((notify: () => void) => {
    const vv = globalThis.visualViewport;
    vv?.addEventListener('resize', notify);
    globalThis.addEventListener?.('focusin', notify);
    globalThis.addEventListener?.('focusout', notify);
    return () => {
      vv?.removeEventListener('resize', notify);
      globalThis.removeEventListener?.('focusin', notify);
      globalThis.removeEventListener?.('focusout', notify);
    };
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => {
      const vv = globalThis.visualViewport;
      return vv ? keyboardUp(globalThis.innerHeight, vv.height, editingNow()) : false;
    },
    () => false,
  );
}
