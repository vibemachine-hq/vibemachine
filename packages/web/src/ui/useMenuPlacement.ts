/**
 * The fixed place of a small menu while it is open (VM-2097, `menuPlacement`): measured from its button, above the phone
 * tab bar and the on-screen keyboard, and again on resize and while anything scrolls. Until it is measured the menu is
 * laid out but hidden.
 * With `list` it is the list of a field, at most that many px high (`listPlacement`, VM-2811). A new `content` value
 * measures again: what is around the button or in the menu changed its size while it is open (VM-2812).
 */
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { PHONE_QUERY, useMediaQuery } from './media.js';
import { listPlacement, menuPlacement } from './menuPlacement.js';
import { TAB_BAR_PX } from './phoneBars.js';

/** Height at the bottom of the window that the on-screen keyboard covers (0 while the page is zoomed). */
function keyboardInset(): number {
  const v = window.visualViewport;
  return v && v.scale === 1 ? Math.max(0, window.innerHeight - v.offsetTop - v.height) : 0;
}

export function useMenuPlacement<B extends HTMLElement = HTMLButtonElement, M extends HTMLElement = HTMLDivElement>(
  open: boolean,
  list?: number,
  content?: string | number,
) {
  const button = useRef<B>(null);
  const menu = useRef<M>(null);
  const phone = useMediaQuery(PHONE_QUERY);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const measure = () => {
      if (!button.current) return;
      const at = button.current.getBoundingClientRect();
      const height = menu.current?.scrollHeight ?? 0;
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const inset = Math.max(phone ? TAB_BAR_PX : 0, keyboardInset());
      setPlace(
        list === undefined
          ? menuPlacement(at, height, viewport, inset)
          : listPlacement(at, height, viewport, inset, list),
      );
    };
    measure();
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    document.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
      document.removeEventListener('scroll', measure, true);
    };
  }, [open, phone, list, content]);
  const style: CSSProperties = place ?? { position: 'fixed', visibility: 'hidden' };
  return { button, menu, style };
}
