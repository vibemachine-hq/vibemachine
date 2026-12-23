import { MoreHorizontal } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useBackCloses } from '../../ui/backClose.js';

export interface SessionMenuItem {
  label: string;
  icon: ReactNode;
  /** One line under the label: what the action does (a phone has no tooltip). */
  hint: string;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
}

/**
 * The session actions of a narrow chat card (task VM-967): one "⋯" button instead of a row of icon buttons, so the
 * state pill stays readable on phones and Sleep is still reachable. Closes on an outside tap, Escape and a choice.
 */
export function SessionMenu({
  items,
  footer = null,
  dense = false,
}: {
  items: SessionMenuItem[];
  /** Read-only facts under the actions (simple mode's stats and model, VM-2203). */
  footer?: ReactNode;
  /** A desktop-sized button from md up (simple mode uses the menu at every width, VM-2203). */
  dense?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useBackCloses(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as globalThis.Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  if (items.length === 0 && !footer) return null;
  return (
    <div ref={box} className="relative shrink-0">
      <button
        type="button"
        aria-label="Session actions"
        title="Session actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`inline-flex size-11 items-center justify-center rounded-md border border-bd bg-s2 text-tx hover:bg-s3 ${dense ? 'md:size-8' : ''}`}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open ? (
        <div
          role="menu"
          aria-label="Session actions"
          className="absolute right-0 z-30 mt-1 w-64 max-w-[calc(100vw-24px)] rounded-lg border border-bd bg-s1 py-1 text-start shadow-xl"
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              aria-label={it.label}
              title={it.hint}
              disabled={it.disabled}
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
              className={`flex min-h-11 w-full items-start gap-2.5 px-3 py-2 text-start hover:bg-s2 disabled:cursor-not-allowed disabled:opacity-50 ${it.danger ? 'text-red' : 'text-tx'}`}
            >
              <span className="mt-0.5 shrink-0" aria-hidden="true">
                {it.icon}
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-semibold">{it.label}</span>
                <span className="block text-[12px] text-tx3">{it.hint}</span>
              </span>
            </button>
          ))}
          {footer ? <div className={items.length ? 'mt-1 border-t border-bd' : ''}>{footer}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
