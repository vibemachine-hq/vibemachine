// VM-2652: a dialog whose field takes the focus on opening still knows the control that opened it.
import { describe, expect, it } from 'vitest';
import { lastFocusedOutside, rememberFocus } from './useModal.js';

const el = (name: string) => ({ name }) as unknown as HTMLElement;
const dialog = (...inside: HTMLElement[]) => ({ contains: (n: Node | null) => inside.includes(n as HTMLElement) });

describe('the control focus returns to', () => {
  it('is the last one focused outside the dialog, whatever the dialog focused since', () => {
    const [before, opener, field, other] = [el('before'), el('opener'), el('field'), el('other')];
    rememberFocus(before);
    rememberFocus(opener);
    expect(lastFocusedOutside(dialog(field))).toBe(opener); // no autofocus: the opener still has it
    rememberFocus(field);
    rememberFocus(other);
    expect(lastFocusedOutside(dialog(field, other))).toBe(opener);
    // A dialog opened from the first one goes back to the field there.
    expect(lastFocusedOutside(dialog(other))).toBe(field);
  });

  it('is unknown when only the dialog had the focus lately; old elements are not kept', () => {
    const fields = Array.from({ length: 8 }, (_, i) => el(`f${i}`));
    fields.forEach(rememberFocus);
    expect(lastFocusedOutside(dialog(...fields))).toBeNull();
  });
});
