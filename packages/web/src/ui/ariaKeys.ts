/**
 * Keyboard models of the ARIA roles the UI declares (VM-2053), in one place for every page instead of per component:
 * - `role="menu"`: opening it moves focus to its first item; ArrowUp/ArrowDown/Home/End move between the items;
 *   Escape closes it (through its button when the menu does not close itself) and returns focus to the button.
 * - `role="radiogroup"`: the arrow keys and Home/End move to the previous/next radio and select it (only move the
 *   focus with `data-arrows="focus"`).
 * - `role="tablist"`: ArrowLeft/ArrowRight (ArrowUp/ArrowDown when vertical) and Home/End move to a tab and open it.
 * A component that handles a key itself calls `preventDefault()` and is left alone. A radiogroup or tablist is one Tab
 * stop: its components set `tabIndex` from `rovingTabIndexes`.
 */

const MENU_ITEM = '[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]';
/** Items of a menu whose entries carry no menuitem role (plain buttons and links). */
const MENU_FALLBACK = 'button,a[href]';
const TRIGGER = '[aria-haspopup="menu"],[aria-haspopup="true"]';

/** The option index a key moves to among `count` options from `index` (wrapping), or null for any other key. */
export function stepIndex(
  index: number,
  count: number,
  key: string,
  orientation: 'vertical' | 'horizontal' | 'both',
): number | null {
  if (count <= 0) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const prev =
    orientation === 'vertical' ? ['ArrowUp'] : orientation === 'horizontal' ? ['ArrowLeft'] : ['ArrowUp', 'ArrowLeft'];
  const next =
    orientation === 'vertical'
      ? ['ArrowDown']
      : orientation === 'horizontal'
        ? ['ArrowRight']
        : ['ArrowDown', 'ArrowRight'];
  if (next.includes(key)) return index < 0 ? 0 : (index + 1) % count;
  if (prev.includes(key)) return index < 0 ? count - 1 : (index - 1 + count) % count;
  return null;
}

/**
 * Tab indexes of the options of a radiogroup or tablist: the selected enabled option is the group's one Tab stop;
 * without one the first enabled option is (`enabled` defaults to all).
 */
export function rovingTabIndexes(selected: readonly boolean[], enabled?: readonly boolean[]): (0 | -1)[] {
  const ok = (i: number) => enabled?.[i] ?? true;
  let stop = selected.findIndex((s, i) => s && ok(i));
  if (stop < 0) stop = selected.findIndex((_, i) => ok(i));
  return selected.map((_, i) => (i === stop ? 0 : -1));
}

/** Tab index of option `index` of `items` (all enabled) whose selected one `selected` names; see `rovingTabIndexes`. */
export function rovingTabIndex<T>(items: readonly T[], index: number, selected: (item: T) => boolean): 0 | -1 {
  return rovingTabIndexes(items.map(selected))[index] ?? -1;
}

function enabled(el: HTMLElement): boolean {
  return (
    !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true' && el.getClientRects().length > 0
  );
}

/** The enabled, visible items of a menu (not those of a nested menu). */
export function menuItems(menu: HTMLElement): HTMLElement[] {
  const own = (sel: string) =>
    [...menu.querySelectorAll<HTMLElement>(sel)].filter((el) => el.closest('[role="menu"]') === menu && enabled(el));
  const items = own(MENU_ITEM);
  return items.length ? items : own(MENU_FALLBACK);
}

/** The button that opened a menu: named by `aria-controls`, else the nearest expanded menu button around it. */
export function menuTrigger(menu: HTMLElement): HTMLElement | null {
  const doc = menu.ownerDocument;
  if (menu.id) {
    const named = doc.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`);
    if (named) return named;
  }
  for (let up = menu.parentElement; up; up = up.parentElement) {
    const found = [...up.querySelectorAll<HTMLElement>(TRIGGER)].find(
      (el) => !menu.contains(el) && el.getAttribute('aria-expanded') === 'true',
    );
    if (found) return found;
  }
  return null;
}

function options(group: HTMLElement, role: 'radio' | 'tab'): HTMLElement[] {
  const owner = role === 'radio' ? '[role="radiogroup"]' : '[role="tablist"]';
  return [...group.querySelectorAll<HTMLElement>(`[role="${role}"]`)].filter(
    (el) => el.closest(owner) === group && enabled(el),
  );
}

function moveIn(
  e: KeyboardEvent,
  items: HTMLElement[],
  current: HTMLElement,
  orientation: 'vertical' | 'horizontal' | 'both',
) {
  const to = stepIndex(items.indexOf(current), items.length, e.key, orientation);
  if (to === null) return null;
  e.preventDefault();
  const el = items[to];
  el?.focus();
  return el ?? null;
}

/** Installs the keyboard models on a document; returns the uninstall. */
export function installAriaKeys(doc: Document): () => void {
  const win = doc.defaultView;
  if (!win) return () => {};
  // The element that had the focus last: when it is gone (the phone sheet swaps its button for the menu), a new menu
  // takes the focus.
  let last: Element | null = null;

  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target instanceof win.HTMLElement ? e.target : null;
    if (!target) return;
    const menu = target.closest<HTMLElement>('[role="menu"]');
    if (menu) {
      if (e.key === 'Escape') {
        const trigger = menuTrigger(menu);
        if (!trigger) return;
        win.setTimeout(() => {
          // The menu did not close on Escape itself: its button toggles it.
          if (menu.isConnected && trigger.getAttribute('aria-expanded') === 'true') trigger.click();
          const active = doc.activeElement;
          if (trigger.isConnected && (!active || active === doc.body || menu.contains(active) || !menu.isConnected)) {
            trigger.focus();
          }
        }, 0);
        return;
      }
      if (target.matches('input,textarea,select,[contenteditable="true"]')) return;
      moveIn(e, menuItems(menu), target, 'vertical');
      return;
    }
    const radio = target.closest<HTMLElement>('[role="radio"]');
    const radios = radio?.closest<HTMLElement>('[role="radiogroup"]');
    if (radio && radios) {
      const el = moveIn(e, options(radios, 'radio'), radio, 'both');
      // `data-arrows="focus"`: choosing has consequences (closes a sheet, asks to confirm): arrows only move the focus,
      // Enter or Space chooses.
      if (el && radios.dataset.arrows !== 'focus' && el.getAttribute('aria-checked') !== 'true') el.click();
      return;
    }
    const tab = target.closest<HTMLElement>('[role="tab"]');
    const tabs = tab?.closest<HTMLElement>('[role="tablist"]');
    if (tab && tabs) {
      const vertical = tabs.getAttribute('aria-orientation') === 'vertical';
      const el = moveIn(e, options(tabs, 'tab'), tab, vertical ? 'vertical' : 'horizontal');
      if (el && el.getAttribute('aria-selected') !== 'true') el.click();
    }
  };

  // A menu that opens from its button (or replaces it, as the phone sheet's views do) takes the focus.
  const focusOpened = (menu: HTMLElement) => {
    win.requestAnimationFrame(() => {
      if (!menu.isConnected) return;
      const active = doc.activeElement;
      if (active && menu.contains(active)) return;
      const fromTrigger = active instanceof win.HTMLElement && active.matches(TRIGGER);
      const fromGone = (!active || active === doc.body) && last !== null && !last.isConnected;
      if (fromTrigger || fromGone) menuItems(menu)[0]?.focus();
    });
  };
  const observer = new win.MutationObserver((records) => {
    for (const r of records) {
      for (const node of r.addedNodes) {
        if (!(node instanceof win.HTMLElement)) continue;
        if (node.matches('[role="menu"]')) focusOpened(node);
        for (const m of node.querySelectorAll<HTMLElement>('[role="menu"]')) focusOpened(m);
      }
    }
  });
  const onFocusIn = (e: FocusEvent) => {
    last = e.target instanceof win.Element ? e.target : null;
  };

  doc.addEventListener('keydown', onKey);
  doc.addEventListener('focusin', onFocusIn);
  observer.observe(doc.body, { childList: true, subtree: true });
  return () => {
    doc.removeEventListener('keydown', onKey);
    doc.removeEventListener('focusin', onFocusIn);
    observer.disconnect();
  };
}
