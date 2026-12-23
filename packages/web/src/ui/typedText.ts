/**
 * Whether text typed into a modal would be lost by closing it (VM-2585): the shared Dialog asks before Escape, a click
 * beside it or ✕ drops it. It watches the text fields in the DOM, so no form has to say what it holds. A field that is
 * gone (a finished step, the form replaced by its result) or back at its old value does not count; neither do search
 * fields and fields marked `data-discard-ok` (a name typed to confirm a deletion, an optional label).
 */
import { useEffect, useState, type RefObject } from 'react';

type Field = { value: string; isConnected: boolean };

/** The text fields of one modal and what each held before the user typed in it. */
export class TypedText {
  private before = new WeakMap<Field, string>();
  private typed = new Set<Field>();

  /** About to be edited. A value the page fills in later (a loaded default) counts as the start until the first key. */
  start(f: Field): void {
    if (!this.typed.has(f)) this.before.set(f, f.value);
  }

  input(f: Field): void {
    if (!this.before.has(f)) this.before.set(f, '');
    this.typed.add(f);
  }

  /** Closing now loses typed text. */
  unsaved(): boolean {
    return [...this.typed].some((f) => f.isConnected && f.value !== this.before.get(f));
  }

  /** A field still holds typed text; one emptied (its text was sent, or dropped by hand) does not count. */
  holdsText(): boolean {
    for (const f of this.typed) if (!f.isConnected) this.typed.delete(f);
    return [...this.typed].some((f) => f.value.trim() !== '' && f.value !== this.before.get(f));
  }
}

const TEXT_TYPES = new Set(['text', 'url', 'email', 'tel', 'password', 'number']);

function textField(target: EventTarget | null): Field | null {
  const text =
    target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && TEXT_TYPES.has(target.type));
  return text && !(target as HTMLElement).closest('[data-discard-ok]') ? (target as HTMLInputElement) : null;
}

/** Watches the text fields inside `root`; the answer is read when the modal is about to close. */
export function useTypedText(root: RefObject<HTMLElement | null>): TypedText {
  const [fields] = useState(() => new TypedText());
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const start = (e: Event) => {
      const f = textField(e.target);
      if (f) fields.start(f);
    };
    const input = (e: Event) => {
      const f = textField(e.target);
      if (f) fields.input(f);
    };
    // beforeinput too: an autofocus field has its focus before this listener exists.
    el.addEventListener('focusin', start);
    el.addEventListener('beforeinput', start);
    el.addEventListener('input', input);
    return () => {
      el.removeEventListener('focusin', start);
      el.removeEventListener('beforeinput', start);
      el.removeEventListener('input', input);
    };
  }, [root, fields]);
  return fields;
}
