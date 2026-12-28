// VM-3097: Escape in a dialog over a drawer closes the dialog only, whichever of the two listens first.
import { describe, expect, it, vi } from 'vitest';
import { listenEscape } from './drawerEscape.js';

type Listener = (e: KeyboardEvent) => void;

/** A window's keydown listeners: the capture ones run first, then (unless a popover stopped the key) the others. */
function fakeWindow() {
  const list: { fn: Listener; capture: boolean }[] = [];
  return {
    list,
    addEventListener: (_: string, fn: unknown, capture = false) =>
      void list.push({ fn: fn as Listener, capture: capture as boolean }),
    removeEventListener: (_: string, fn: unknown, capture = false) =>
      void list.splice(
        list.findIndex((l) => l.fn === fn && l.capture === capture),
        1,
      ),
    press(key: string, stopped = false) {
      for (const phase of stopped ? [true] : [true, false])
        for (const l of list.filter((x) => x.capture === phase)) l.fn({ key } as KeyboardEvent);
    },
  };
}

describe('Escape of a drawer', () => {
  it.each(['dialog', 'drawer'])('closes the dialog, then the drawer (the %s listens first)', (first) => {
    const win = fakeWindow();
    let dialog = true;
    const close = vi.fn();
    const listenDialog = () =>
      win.addEventListener('keydown', (e: KeyboardEvent) => e.key === 'Escape' && (dialog = false));
    if (first === 'dialog') listenDialog();
    listenEscape(win as unknown as Window, () => dialog, close);
    if (first === 'drawer') listenDialog();
    win.press('Escape');
    expect(dialog).toBe(false);
    expect(close).not.toHaveBeenCalled();
    win.press('a');
    expect(close).not.toHaveBeenCalled();
    win.press('Escape');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('leaves the key to a popover that stops it, and stops listening', () => {
    const win = fakeWindow();
    const close = vi.fn();
    const stop = listenEscape(win as unknown as Window, () => false, close);
    win.press('Escape', true);
    expect(close).not.toHaveBeenCalled();
    stop();
    expect(win.list).toEqual([]);
  });
});
