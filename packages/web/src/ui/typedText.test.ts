// Which typed text closing a dialog would lose (VM-2585).
import { describe, expect, it } from 'vitest';
import { TypedText } from './typedText.js';

const field = (value = '') => ({ value, isConnected: true });
const type = (t: TypedText, f: ReturnType<typeof field>, value: string) => {
  t.start(f);
  f.value = value;
  t.input(f);
};

describe('TypedText', () => {
  it('typed text counts, untouched and restored fields do not', () => {
    const t = new TypedText();
    const f = field('old');
    t.start(f);
    expect(t.unsaved()).toBe(false);
    type(t, f, 'older');
    expect(t.unsaved()).toBe(true);
    type(t, f, 'old');
    expect(t.unsaved()).toBe(false);
  });

  it('a default the page fills in is no typed text', () => {
    const t = new TypedText();
    const f = field();
    t.start(f);
    f.value = 'loaded';
    expect(t.unsaved()).toBe(false);
    type(t, f, 'loaded and changed');
    expect(t.unsaved()).toBe(true);
  });

  it('a field that is gone (the form shows its result) no longer counts', () => {
    const t = new TypedText();
    const f = field();
    type(t, f, 'name');
    f.isConnected = false;
    expect(t.unsaved()).toBe(false);
  });

  it('an input event without a start counts from empty', () => {
    const t = new TypedText();
    const f = field('typed');
    t.input(f);
    expect(t.unsaved()).toBe(true);
  });

  it('holdsText: typed text that is still there; emptied (sent), taken back or gone does not count (VM-2682)', () => {
    const t = new TypedText();
    const note = field('');
    type(t, note, 'half a note');
    expect(t.holdsText()).toBe(true);
    note.value = '';
    expect(t.holdsText()).toBe(false);
    // A kept draft that was sent: its start value is not empty.
    const draft = field('kept draft');
    type(t, draft, 'kept draft, more');
    expect(t.holdsText()).toBe(true);
    draft.value = 'kept draft';
    expect(t.holdsText()).toBe(false);
    draft.value = '';
    expect(t.holdsText()).toBe(false);
    draft.value = 'again';
    draft.isConnected = false;
    expect(t.holdsText()).toBe(false);
  });
});
