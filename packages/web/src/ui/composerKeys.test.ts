// Composer keys (task 529): Enter sends by default, Ctrl/Shift+Enter new line, swapped by `ui.send_with`, IME-safe.
import { describe, expect, it } from 'vitest';
import { composerKey, sendHint } from './composerKeys.js';

const k = (over: Partial<Parameters<typeof composerKey>[0]> = {}) => ({
  key: 'Enter',
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...over,
});

describe('composerKey (task 529)', () => {
  it('enter mode: Enter sends, Ctrl/Cmd+Enter inserts a new line, Shift+Enter is the browser new line', () => {
    expect(composerKey(k(), 'enter')).toBe('send');
    expect(composerKey(k({ ctrlKey: true }), 'enter')).toBe('newline');
    expect(composerKey(k({ metaKey: true }), 'enter')).toBe('newline');
    expect(composerKey(k({ shiftKey: true }), 'enter')).toBeNull();
    expect(composerKey(k({ key: 'a' }), 'enter')).toBeNull();
  });

  it('ctrl_enter mode: only Ctrl/Cmd+Enter sends', () => {
    expect(composerKey(k(), 'ctrl_enter')).toBeNull();
    expect(composerKey(k({ ctrlKey: true }), 'ctrl_enter')).toBe('send');
    expect(composerKey(k({ metaKey: true }), 'ctrl_enter')).toBe('send');
  });

  it('never sends during an IME composition; on a touch-only device Enter is a new line', () => {
    expect(composerKey(k({ isComposing: true }), 'enter')).toBeNull();
    expect(composerKey(k({ nativeEvent: { isComposing: true } }), 'enter')).toBeNull();
    // Safari: the composition has ended, only the key code tells (VM-2651).
    expect(composerKey(k({ keyCode: 229, nativeEvent: { isComposing: false } }), 'enter')).toBeNull();
    expect(composerKey(k(), 'enter', true)).toBeNull();
    expect(sendHint('enter')).toMatch(/^Enter sends/);
    expect(sendHint('ctrl_enter')).toMatch(/^Ctrl\+Enter sends/);
  });
});

describe('send hint by pointer (VM-403)', () => {
  it('says what Enter does: sends with a fine pointer, a new line on touch', () => {
    expect(sendHint('enter', false)).toBe('Enter sends · Shift+Enter or Ctrl+Enter for a new line');
    expect(sendHint('ctrl_enter', false)).toBe('Ctrl+Enter sends · Enter for a new line');
    for (const mode of ['enter', 'ctrl_enter'] as const) {
      expect(sendHint(mode, true)).toBe('Enter adds a new line · tap Send to send');
      expect(sendHint(mode, true)).not.toMatch(/Enter sends/);
    }
  });
});
