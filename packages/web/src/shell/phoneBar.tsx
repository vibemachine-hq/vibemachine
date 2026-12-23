/**
 * The phone frame's top bar slot (design VM-1598, task VM-1625). On project pages the shell leaves its 48 px top bar
 * to the page: the project fills it with back · name and section ▾ · Needs you · ⋮ through {@link PhoneBar}. Outside
 * the shell (component tests) the bar renders in place.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * The shell's top bar element on phone project pages: null while the shell has no slot for a page bar (desktop, global
 * pages, or the slot not mounted yet), undefined outside the shell.
 */
export const PhoneBarSlot = createContext<HTMLElement | null | undefined>(undefined);

/** Height of the phone top bar (design VM-1598: one 48 px bar). */
export const PHONE_BAR_PX = 48;

/** The phone top bar's row (inside a 48 px header, its border included), 44 px targets with 4 px edges (the artboard's `.tb`). */
export const PHONE_BAR_ROW = 'flex h-full min-w-0 items-center gap-0.5 px-1';

/** Renders `children` into the shell's top bar; in place outside the shell; nothing while the slot mounts. */
export function PhoneBar({ children }: { children: ReactNode }) {
  const slot = useContext(PhoneBarSlot);
  if (slot === undefined) return <>{children}</>;
  return slot ? createPortal(children, slot) : null;
}

/**
 * The desktop top bar's place beside the page title (VM-2756): a project page puts its pencil and pin there, or the
 * rename form instead of the name. null while the shell has no such place, undefined outside the shell.
 */
export const TitleSlot = createContext<HTMLElement | null | undefined>(undefined);

/** Renders `children` beside the top bar's title; in place outside the shell; nothing while the slot mounts. */
export function BesideTitle({ children }: { children: ReactNode }) {
  const slot = useContext(TitleSlot);
  if (slot === undefined) return <>{children}</>;
  return slot ? createPortal(children, slot) : null;
}
