// VM-2652: a dialog whose field takes the focus on opening still knows the control that opened it.
import { describe, expect, it } from 'vitest';
import { lastFocusedOutside, ModalStack, rememberFocus } from './useModal.js';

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

// VM-3099: the drawer turned modal under an open sheet and made the sheet inert.
describe('the open modals', () => {
  it('leave only the top one usable; a panel that turns modal goes beneath them', () => {
    let usable: HTMLElement | null = null;
    const stack = new ModalStack((root) => {
      expect(usable).toBeNull(); // the last one was undone first
      usable = root;
      return () => (usable = null);
    });
    const [sheet, drawer, question] = [el('sheet'), el('drawer'), el('question')];
    const closeSheet = stack.add(sheet);
    const closeDrawer = stack.add(drawer, true);
    expect(usable).toBe(sheet);
    const closeQuestion = stack.add(question);
    expect(usable).toBe(question);
    closeQuestion();
    expect(usable).toBe(sheet);
    closeSheet();
    expect(usable).toBe(drawer);
    closeDrawer();
    expect(usable).toBeNull();
    expect(stack.top).toBeUndefined();
  });

  it('keep the page inert when the panel beneath stops being modal', () => {
    const inert = new Set<HTMLElement>();
    const stack = new ModalStack((root) => (inert.add(root), () => inert.delete(root)));
    const [drawer, dialog] = [el('drawer'), el('dialog')];
    const layout = stack.add(drawer);
    stack.add(dialog);
    layout();
    expect([...inert]).toEqual([dialog]);
  });
});
