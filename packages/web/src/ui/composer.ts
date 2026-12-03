/**
 * Message composers (task 529): Enter sends, Ctrl/Shift+Enter (Cmd on macOS) inserts a new line — or, with config
 * `ui.send_with: ctrl_enter`, Ctrl+Enter sends and Enter is a new line. Never sends while an IME composition is
 * active; on a touch device without a hardware keyboard the on-screen Enter is a new line and the Send button sends.
 */
import type { KeyboardEvent } from 'react';
import { useGlobalEffectiveConfig } from './slots.js';

export type SendWith = 'enter' | 'ctrl_enter';

type Key = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'> & {
  nativeEvent?: { isComposing?: boolean };
  isComposing?: boolean;
};

/** What a key press in a composer does: send, insert a new line ourselves, or leave it to the browser (null). */
export function composerKey(e: Key, mode: SendWith, touchOnly = false): 'send' | 'newline' | null {
  if (e.key !== 'Enter' || e.isComposing || e.nativeEvent?.isComposing || e.altKey) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (mode === 'ctrl_enter') return mod ? 'send' : null;
  if (mod) return 'newline'; // a textarea ignores Ctrl+Enter by itself
  if (e.shiftKey || touchOnly) return null; // the browser inserts the new line
  return 'send';
}

/** A touch screen without a fine pointer: most likely no hardware keyboard. */
export function touchOnly(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(pointer: coarse)').matches && !window.matchMedia('(any-pointer: fine)').matches;
}

/** Inserts a new line at the caret of a controlled textarea. */
function insertNewline(el: HTMLTextAreaElement, set: (v: string) => void): void {
  const { selectionStart: a, selectionEnd: b, value } = el;
  set(`${value.slice(0, a)}\n${value.slice(b)}`);
  requestAnimationFrame(() => el.setSelectionRange(a + 1, a + 1));
}

/** The composer's key hint (VM-403): on a touch-only device Enter is a new line and the Send button sends. */
export function sendHint(mode: SendWith, touch = false): string {
  if (touch) return 'Enter adds a new line · tap Send to send';
  return mode === 'enter'
    ? 'Enter sends · Shift+Enter or Ctrl+Enter for a new line'
    : 'Ctrl+Enter sends · Enter for a new line';
}

/** The owner's setting (`ui.send_with`), with the key handler and hint for a composer. */
export function useComposerKeys(send: () => void, setText: (v: string) => void) {
  const effective = useGlobalEffectiveConfig().data as { ui?: { send_with?: SendWith } } | undefined;
  const mode: SendWith = effective?.ui?.send_with ?? 'enter';
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = composerKey(e, mode, touchOnly());
    if (!action) return;
    e.preventDefault();
    if (action === 'send') send();
    else insertNewline(e.currentTarget, setText);
  };
  return { mode, onKeyDown, hint: sendHint(mode, touchOnly()) };
}
