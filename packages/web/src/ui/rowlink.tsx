/**
 * Whole-row click targets (task 534): one shared pattern for every list row/card that has a primary destination.
 *
 * - The row keeps one real primary target, `<RowLink to=…>` (a router `<Link>`) or `<RowButton>` (open/expand), marked
 *   `data-row-link`. Keyboard focus, Enter, middle-click and Ctrl/⌘-click on the link itself are native.
 * - The row gets `ROW` (pointer cursor, hover background, the same background while its primary target has keyboard focus)
 *   and `rowClick` as `onClick` + `onAuxClick`: a click on empty space or plain text forwards to the primary target —
 *   Ctrl/⌘/Shift-click and middle-click open a link in a new tab. Clicks on nested buttons, links, inputs, menus,
 *   labels, a dialog the row renders (VM-2660: its text and title too) or anything marked `data-row-stop` keep their own behaviour, and a click that ends a text selection does
 *   nothing, so text in the row stays selectable (an absolutely stretched overlay link would block that).
 * - `<tr>` rows use the same handler; the primary link sits in the first cell.
 */
import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';

/**
 * Classes for a row/card whose whole surface is a click target (combine with the row's own layout classes): pointer,
 * hover background, and the same background while the primary target has keyboard focus (which keeps its own ring).
 */
export const ROW = 'cursor-pointer hover:bg-s2 has-[[data-row-link]:focus-visible]:bg-s2';

const INTERACTIVE =
  'a,button,input,select,textarea,label,summary,[role="button"],[role="menuitem"],[role="menu"],[role="checkbox"],[role="switch"],[role="tab"],[contenteditable="true"],[role="dialog"],[role="alertdialog"],[data-row-stop]';

/** True when a pointer event should open a new tab (Ctrl/⌘/Shift or middle button). */
function wantsNewTab(e: MouseEvent): boolean {
  return e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey;
}

/**
 * Row `onClick` / `onAuxClick`: forwards a click on the row's empty space to its `[data-row-link]` target.
 * Exported for tests; use via `rowProps`.
 */
export function rowClick(e: MouseEvent<HTMLElement>): void {
  if (e.defaultPrevented || e.button > 1) return;
  const row = e.currentTarget;
  const target = e.target as Element | null;
  // React hands a portal's clicks to the row that rendered it: what is not in the row's own markup is no click on it.
  if (target && !row.contains(target)) return;
  const hit = target?.closest?.(INTERACTIVE);
  // A nested control (or the primary target itself) handles its own click.
  if (hit && row.contains(hit)) return;
  // Releasing the mouse after selecting text in the row is not a click on the row.
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
  if (sel && !sel.isCollapsed && sel.toString().trim() !== '') return;
  const primary = row.querySelector<HTMLElement>('[data-row-link]');
  if (!primary) return;
  if (primary.tagName === 'A' && wantsNewTab(e)) {
    e.preventDefault();
    window.open((primary as HTMLAnchorElement).href, '_blank', 'noopener');
    return;
  }
  // Plain left click: activate the target like a click on it (the router link navigates in-app).
  if (e.button === 0 && !wantsNewTab(e)) primary.click();
}

/** Props for a clickable row: `<li {...rowProps()} className={`${ROW} …`}>`. */
export function rowProps(): { onClick: typeof rowClick; onAuxClick: typeof rowClick; 'data-row': '' } {
  return { onClick: rowClick, onAuxClick: rowClick, 'data-row': '' };
}

/** The row's primary navigation link (a real `<a>`: keyboard, middle-click and Ctrl+click work natively). */
export function RowLink({ className = '', ...props }: LinkProps & { children?: ReactNode }) {
  return <Link {...props} data-row-link="" className={className} />;
}

/** The row's primary open/expand action when it has no URL (e.g. an inbox card that expands). */
export function RowButton({ className = '', type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props} type={type} data-row-link="" className={className} />;
}
