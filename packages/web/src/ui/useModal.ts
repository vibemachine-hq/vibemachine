/**
 * Keyboard focus of modals (VM-2052, WAI-ARIA dialog pattern, WCAG 2.4.3): when a modal opens, focus moves into it
 * (unless a child already focused itself, e.g. an autofocus field); Tab and Shift+Tab stay inside it; everything else on
 * the page becomes `inert` (no focus, no clicks, hidden from screen readers); when it closes, focus returns to the
 * control that opened it. Modals stack: only the top one traps Tab and answers `isTopModal`.
 *
 * `root` is the modal's outermost element (scrim included: the scrim must stay clickable, so it is not made inert);
 * the focus target is its `[role="dialog"]` element, else the root itself (give it `tabIndex={-1}`).
 * Back closes it through `onBack` (VM-2715); a modal with an address of its own gives none, the router closes it.
 * `modal: false` (a side panel such as the desktop task drawer) only moves focus in and returns it.
 */
import { useEffect, type RefObject } from 'react';
import { useBackCloses } from './backClose.js';

const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), ' +
  'textarea:not([disabled]), iframe, summary, [contenteditable=""], [contenteditable="true"], [tabindex]';

const stack: HTMLElement[] = [];

/** Whether `el` is (inside) the modal on top: Escape handlers of modals under it ignore the key. */
export function isTopModal(el: Element | null | undefined): boolean {
  const top = stack.at(-1);
  return !top || (!!el && top.contains(el));
}

/** The elements Tab reaches inside `root`, in DOM order (tabindex ≥ 0, visible, not inert). */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.closest('[inert]') &&
      // Hidden elements (display: none, collapsed sections) take no focus; without the API (jsdom) all count.
      (typeof el.checkVisibility !== 'function' || el.checkVisibility()),
  );
}

/** Makes every element outside `root` inert (siblings of `root` and of each ancestor); returns the undo. */
export function inertOutside(root: HTMLElement): () => void {
  const changed: HTMLElement[] = [];
  for (let node: HTMLElement | null = root; node && node !== document.body; node = node.parentElement) {
    const parent: HTMLElement | null = node.parentElement;
    if (!parent) break;
    for (const sibling of parent.children) {
      if (sibling === node || !(sibling instanceof HTMLElement)) continue;
      if (sibling.inert || sibling.hasAttribute('inert')) continue;
      if (['SCRIPT', 'STYLE', 'TEMPLATE', 'LINK'].includes(sibling.tagName)) continue;
      sibling.setAttribute('inert', '');
      changed.push(sibling);
    }
  }
  return () => {
    for (const el of changed) el.removeAttribute('inert');
  };
}

/**
 * The elements focused last (newest first) and the last menu button (`aria-haspopup`) focused: a menu item that opens a
 * dialog is gone by the time the dialog mounts (the menu closed), so focus returns to the menu's button instead of
 * `<body>`. A few, not one: an autofocus field of the dialog takes the focus before the hook runs (VM-2652).
 */
const KEPT_FOCUS = 8;
const recentFocus: HTMLElement[] = [];
let lastMenuButton: HTMLElement | null = null;

export function rememberFocus(el: HTMLElement): void {
  recentFocus.unshift(el);
  recentFocus.length = Math.min(recentFocus.length, KEPT_FOCUS);
}

/** The element focused last outside `root`, also when `root` has the focus by now. */
export function lastFocusedOutside(root: Pick<HTMLElement, 'contains'>): HTMLElement | null {
  return recentFocus.find((el) => !root.contains(el)) ?? null;
}

if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    (e) => {
      if (!(e.target instanceof HTMLElement)) return;
      rememberFocus(e.target);
      if (e.target.hasAttribute('aria-haspopup')) lastMenuButton = e.target;
    },
    true,
  );
}

/** Where focus goes back to when the modal closes: the opener, else the last one focused outside it, else the menu button. */
function openerOf(root: HTMLElement): () => HTMLElement | null {
  const active = document.activeElement;
  const opener = active instanceof HTMLElement && active !== document.body && !root.contains(active) ? active : null;
  const recent = lastFocusedOutside(root);
  const menu = lastMenuButton;
  return () => [opener, recent, menu].find((el) => !!el && el.isConnected && !el.closest('[inert]')) ?? null;
}

export function useModal(
  root: RefObject<HTMLElement | null>,
  { modal = true, onBack }: { modal?: boolean; onBack?: () => void } = {},
): void {
  useBackCloses(modal, onBack ?? null);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const returnTo = openerOf(el);
    const target = el.querySelector<HTMLElement>('[role="dialog"]') ?? el;
    // The focus target must take focus (a dialog `<form>` or panel without a tabindex).
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    // Children's effects ran first: an autofocus field keeps its focus.
    if (!el.contains(document.activeElement)) target.focus({ preventScroll: true });
    // Back to the opener, unless the close moved focus somewhere on purpose (a navigation, another field).
    const giveBack = () => {
      const active = document.activeElement;
      if (active && active !== document.body && !el.contains(active)) return;
      returnTo()?.focus({ preventScroll: true });
    };
    if (!modal) return giveBack;
    stack.push(el);
    const restoreInert = inertOutside(el);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || stack.at(-1) !== el) return;
      const items = tabbables(el);
      const active = document.activeElement;
      if (items.length === 0) {
        e.preventDefault();
        target.focus({ preventScroll: true });
        return;
      }
      const first = items[0]!;
      const last = items.at(-1)!;
      const inside = !!active && el.contains(active);
      if (e.shiftKey && (!inside || active === first || active === target)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const at = stack.lastIndexOf(el);
      if (at >= 0) stack.splice(at, 1);
      restoreInert();
      giveBack();
    };
  }, [root, modal]);
}
