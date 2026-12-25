/**
 * Phone bottom sheet (design VM-1598 `01-frame`, task VM-1625): a scrim and a panel that rises from the bottom edge
 * over the tab bar, 16 px top radius, a grab handle, a title row and 48 px rows. Escape, Back, the scrim and a
 * navigation close it. Rendered into `document.body`, so no scroll container or sticky block of the page clips it.
 */
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isTopModal, useModal } from './useModal.js';

const ROW_BASE = 'flex min-h-12 w-full items-center gap-3 px-4 text-start text-[14px] hover:bg-s2 focus-visible:bg-s2';
/** One 48 px row of a sheet (DESIGN §2 touch size): icon, label, a count or hint at the end. */
export const SHEET_ROW = `${ROW_BASE} text-tx`;
/** A row that cancels or deletes. `text-red` added to `SHEET_ROW` loses to its `text-tx` (VM-2931). */
export const SHEET_ROW_DANGER = `${ROW_BASE} text-red`;
/**
 * The current row: a filled background, a bold label (the artboard's `.opt.on`) and the accent bar of the active tab
 * at its start edge, so the current section reads at a glance in light and dark (VM-1776).
 */
export const SHEET_ROW_ON = 'bg-s3 font-semibold shadow-[inset_3px_0_0_var(--ac)] hover:bg-s3';
/** A group label between rows ("Other projects"). */
export const SHEET_LABEL = 'px-4 pt-2.5 pb-1 text-[11px] font-semibold tracking-[0.06em] text-tx3 uppercase';
/** The name above a select or field in a sheet (Inbox and Search filters). */
export const SHEET_FIELD = 'text-[11px] font-semibold tracking-[0.06em] text-tx3 uppercase';

export function Sheet({
  title,
  aside,
  label,
  onClose,
  children,
}: {
  /** The bold title row (the project's name, cut to one line). */
  title: ReactNode;
  /** The title row's right end (a link like "All projects", the slug). */
  aside?: ReactNode;
  /** The dialog's accessible name. */
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // Focus moves into the sheet, Tab stays inside, the page behind is inert, focus comes back on close (VM-2052).
  useModal(root, { onBack: onClose });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && isTopModal(root.current) && close.current();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div ref={root} className="fixed inset-0 z-50" data-testid="sheet">
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        className="absolute inset-0 cursor-default"
        style={{ background: 'var(--scrim)' }}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-describedby={id}
        tabIndex={-1}
        className="absolute inset-x-0 bottom-0 flex max-h-[88dvh] flex-col rounded-t-2xl border-t border-bd bg-s1 pt-1.5 pb-[calc(12px+env(safe-area-inset-bottom))] text-tx shadow-[0_-8px_24px_rgba(0,0,0,0.35)] outline-none"
      >
        <div className="mx-auto mt-1 mb-2 h-1 w-9 shrink-0 rounded-sm bg-s3" aria-hidden="true" />
        <div id={id} className="flex min-w-0 shrink-0 items-center gap-2 px-4 pt-1 pb-2">
          <span className="min-w-0 flex-1 truncate text-[15px] font-[650]">{title}</span>
          {aside ? <span className="shrink-0 text-[13px]">{aside}</span> : null}
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
