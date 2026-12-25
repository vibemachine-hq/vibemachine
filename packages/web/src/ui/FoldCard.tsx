/**
 * A card that is one line until it is opened (VM-2790): the title is the switch (the whole line while closed), `hint`
 * says what is inside, `right` (range switch, buttons) shows only when open. The children mount only when open; a card
 * that polls also passes `open` to its query's `enabled`.
 */
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Card } from './kit.js';

export function FoldCard({
  title,
  hint,
  right,
  open,
  onToggle,
  children,
}: {
  title: string;
  hint: string;
  right?: ReactNode;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: ReactNode;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <Card>
      <header
        className={`relative flex min-h-11 flex-wrap items-center justify-between gap-x-3 px-4 ${open ? 'gap-y-1 border-b border-bd py-2 max-md:pt-0' : 'rounded-lg hover:bg-s2 max-md:py-2'}`}
      >
        <h2 className="text-[13px] font-[650]">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => onToggle(!open)}
            className={`flex items-center gap-1.5 text-start ${open ? 'max-md:min-h-11' : 'after:absolute after:inset-0'}`}
          >
            <Chevron size={14} aria-hidden="true" className="shrink-0 text-tx3" />
            {title}
          </button>
        </h2>
        {open ? right : <span className="text-[12px] text-tx3 max-md:basis-full max-md:pl-5">{hint}</span>}
      </header>
      {open ? children : null}
    </Card>
  );
}
