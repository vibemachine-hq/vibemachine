import { expect, it } from 'vitest';
import { type DraftKV, readDraft, writeDraft } from '../../ui/drafts.js';
import { currentEdit, editDraft } from './messageEdit.js';

function kv(): DraftKV {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

it('an edit goes on after a reload and leaves the unsent text of the chat alone (VM-2618)', () => {
  const s = kv();
  writeDraft('controller:P1', 'unsent', 1, s);
  writeDraft(editDraft('I1'), 'rename the flag', 1, s);
  // The delivery list is not loaded yet, then it names the message.
  expect(currentEdit(null, null, s)).toBeNull();
  expect(currentEdit(null, 'I1', s)).toEqual({ inputId: 'I1', text: 'rename the flag' });
  expect(readDraft('controller:P1', s)).toBe('unsent');
  // Cancelled or sent: nothing to go on with.
  writeDraft(editDraft('I1'), '', 2, s);
  expect(currentEdit(null, 'I1', s)).toBeNull();
});

it('an edit under way stays; one sent from the page left before ends when the next message is the last one', () => {
  const s = kv();
  const edit = { inputId: 'I1', text: 'typed' };
  expect(currentEdit(edit, 'I1', s)).toBe(edit);
  expect(currentEdit(edit, null, s)).toBe(edit);
  expect(currentEdit(edit, 'I2', s)).toBeNull();
  writeDraft(editDraft('I1'), 'typed', 1, s);
  expect(currentEdit(edit, 'I2', s)).toBe(edit);
});
