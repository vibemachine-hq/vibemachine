/**
 * A box that scrolls sideways with a visible cue (VM-404, DESIGN.md §6 "tables scroll inside their own box"): while
 * more content sits to the right, a fade covers the right edge and a hint line below names what is hidden, so a
 * cut-off column never looks like the end of the table.
 */
import { ChevronsRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

/** Whether more content lies right of the visible part (1 px slack for sub-pixel widths). */
export function moreToRight(m: { scrollLeft: number; clientWidth: number; scrollWidth: number }): boolean {
  return m.scrollLeft + m.clientWidth < m.scrollWidth - 1;
}

export function ScrollX({ children, hint }: { children: ReactNode; hint: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    const el = ref.current;
    if (el) setMore(moreToRight(el));
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', measure);
      ro?.disconnect();
    };
  }, [measure]);
  return (
    <div className="relative min-w-0">
      <div ref={ref} className="overflow-x-auto" data-more-right={more ? '' : undefined}>
        {children}
      </div>
      {more ? (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-s1 to-transparent"
          />
          <p data-testid="scroll-cue" className="flex items-center gap-1 px-4 pb-2 text-[11px] text-tx3">
            <ChevronsRight size={12} aria-hidden="true" />
            {hint}
          </p>
        </>
      ) : null}
    </div>
  );
}
