/**
 * A section's own rows in the phone Section sheet (VM-1632, design VM-1598 §5): the Controller section puts its
 * conversations there (controller pinned, manual chats, New chat), so the page needs no switcher row of its own; the
 * bar's subtitle names the open one. The project page holds the slot; a section fills it while it is mounted.
 */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';

export interface SectionExtra {
  /** The bar's second line instead of the section's label ("Controller · 2 chats"). */
  subtitle: string;
  /** The group's label in the sheet. */
  label: string;
  /** The rows; `close` closes the sheet. */
  body: (close: () => void) => ReactNode;
}

export const SectionExtraSlot = createContext<((extra: SectionExtra | null) => void) | null>(null);

/** Puts `extra` into the slot while mounted; `signature` says when its rows or subtitle changed. */
export function useSectionExtra(extra: SectionExtra | null, signature: string): boolean {
  const set = useContext(SectionExtraSlot);
  const ref = useRef(extra);
  ref.current = extra;
  useEffect(() => {
    const now = ref.current;
    set?.(now ? { ...now, body: (close) => ref.current?.body(close) } : null);
  }, [set, signature]);
  useEffect(() => () => set?.(null), [set]);
  return set !== null;
}
