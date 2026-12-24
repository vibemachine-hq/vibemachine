/**
 * The fixed place of a small menu while it is open (VM-2097, `menuPlacement`): measured from its button, above the phone
 * tab bar, and again on resize and while anything scrolls. Until it is measured the menu is laid out but hidden.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { PHONE_QUERY, useMediaQuery } from './media.js';
import { menuPlacement } from './menuPlacement.js';
import { TAB_BAR_PX } from './phoneBars.js';

export function useMenuPlacement(open: boolean) {
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const phone = useMediaQuery(PHONE_QUERY);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const measure = () => {
      if (!button.current) return;
      setPlace(
        menuPlacement(
          button.current.getBoundingClientRect(),
          menu.current?.scrollHeight ?? 0,
          { width: window.innerWidth, height: window.innerHeight },
          phone ? TAB_BAR_PX : 0,
        ),
      );
    };
    measure();
    window.addEventListener('resize', measure);
    document.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      document.removeEventListener('scroll', measure, true);
    };
  }, [open, phone]);
  const style: CSSProperties = place ?? { position: 'fixed', visibility: 'hidden' };
  return { button, menu, style };
}
