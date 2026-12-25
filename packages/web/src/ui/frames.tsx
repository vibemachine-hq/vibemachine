/**
 * The frames of every dialog and side panel (VM-2741): title 16/650, a 32 px close button (44 px on phones), a line
 * below the title, a body that scrolls and buttons that stay in view.
 *
 * `DialogFrame` has three sizes: `question` (420 px; a sheet from below on phones), `form` (600 px) and `wide` (860 px:
 * lists, logs, previews), which fill the screen of a phone. It keeps the focus inside (VM-2052) and closes on Escape,
 * Back, the scrim and ✕ through `onClose`. `Dialog` (pages/controls.tsx) is the one to use; a form that asks before it
 * loses input (`useDiscardGuard`) or sends on Enter takes the frame itself.
 */
import { X } from 'lucide-react';
import { useEffect, useId, useRef, type ComponentProps, type FormEvent, type ReactNode } from 'react';
import { isTopModal, useModal } from './useModal.js';

export type DialogSize = 'question' | 'form' | 'wide';

const PHONE_FULL = 'max-md:h-full max-md:rounded-none max-md:border-0 max-md:pt-[env(safe-area-inset-top)]';
const SIZE: Record<DialogSize, string> = {
  question:
    'md:max-w-[420px] max-md:max-h-[92dvh] max-md:rounded-t-[14px] max-md:rounded-b-none max-md:border-x-0 max-md:border-b-0',
  form: `md:max-w-[600px] ${PHONE_FULL}`,
  wide: `md:max-w-[860px] ${PHONE_FULL}`,
};
const TITLE = 'min-w-0 text-[16px] leading-snug font-[650] text-tx';

/** ✕ (and other icon buttons of a header): 32 px, 44 px on phones. */
export const FRAME_BUTTON =
  'flex size-8 shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11';

function CloseButton({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <button type="button" aria-label={label} onClick={onClose} className={FRAME_BUTTON}>
      <X size={16} aria-hidden="true" />
    </button>
  );
}

export function DialogFrame({
  title,
  subtitle,
  size = 'question',
  anchor = 'center',
  onClose,
  closeLabel = 'Close',
  onSubmit,
  error,
  actions,
  children,
  bodyClass = '',
  overlay,
  ...card
}: {
  title: string;
  /** A muted line under the title. */
  subtitle?: ReactNode;
  size?: DialogSize;
  /** `top`: the top edge stays put while the body changes its height (VM-703). */
  anchor?: 'center' | 'top';
  onClose: () => void;
  closeLabel?: string;
  /** Makes the card a `<form>`: a `type="submit"` button of `actions` and Enter in a field send it. */
  onSubmit?: (e: FormEvent) => void;
  /** Between the body and the buttons, in view however long the body is. */
  error?: ReactNode;
  actions: ReactNode;
  children: ReactNode;
  bodyClass?: string;
  /** Over the whole card (the hint while files are dragged in). */
  overlay?: ReactNode;
  'data-testid'?: string;
} & Pick<ComponentProps<'div'>, 'onDragEnter' | 'onDragOver' | 'onDragLeave' | 'onDrop'>) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(onClose);
  useEffect(() => {
    latest.current = onClose;
  });
  // Focus in, Tab kept inside, the page behind inert, focus back to the opener on close (VM-2052).
  useModal(root, { onBack: () => latest.current() });
  useEffect(() => {
    // Only the modal on top closes (a confirmation over a dialog, VM-2052). Registered once, before the listener of a
    // question on top: the Escape that closes the question must not reach this dialog as the top one.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !isTopModal(root.current)) return;
      e.preventDefault();
      latest.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const Card = (onSubmit ? 'form' : 'div') as 'div';
  return (
    <div
      ref={root}
      data-no-swipe=""
      className={`fixed inset-0 z-50 flex justify-center p-4 max-md:p-0 ${
        anchor === 'top' ? 'items-start md:pt-[8vh]' : 'items-center'
      } ${size === 'question' ? 'max-md:items-end' : ''}`}
      style={{ background: 'var(--scrim)' }}
    >
      {/* The scrim: a mouse target only (✕ is the keyboard's), out of the Tab order (VM-2052). Its press must not take
          the focus away from the field, where it returns after "Keep editing". */}
      <button
        type="button"
        aria-hidden="true"
        tabIndex={-1}
        className="absolute inset-0 cursor-default"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onClose}
      />
      <Card
        {...card}
        {...(onSubmit ? ({ onSubmit, noValidate: true } as object) : {})}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        tabIndex={-1}
        // Its own text colour, alignment and wrapping: a dialog opened from a muted banner (task 499), a centred empty
        // state or a one-line status (VM-3056) must not inherit them. Never taller than the screen: the body scrolls
        // between the fixed title and buttons (VM-201).
        className={`relative flex max-h-full w-full flex-col rounded-lg border border-bd bg-s1 text-start whitespace-normal text-tx shadow-lg outline-none ${SIZE[size]}`}
      >
        {overlay}
        {size === 'question' ? (
          <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-s3 md:hidden" aria-hidden="true" />
        ) : null}
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-bd py-2 pr-2 pl-4">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-[5px] max-md:py-[11px]">
            {/* A title names things: a long unbroken name wraps instead of running out of the dialog (VM-2896). */}
            <h2 id={id} className={`${TITLE} [overflow-wrap:anywhere]`}>
              {title}
            </h2>
            {subtitle ? <p className="text-[12px] [overflow-wrap:anywhere] text-tx3">{subtitle}</p> : null}
          </div>
          <CloseButton label={closeLabel} onClose={onClose} />
        </header>
        <div className={`min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[13px] text-tx2 ${bodyClass}`}>{children}</div>
        {error}
        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-bd px-4 py-3 max-md:pb-[max(12px,env(safe-area-inset-bottom))]">
          {actions}
        </footer>
      </Card>
    </div>
  );
}

/**
 * The frame of a side panel: 420 px at the right edge (`wide`: 520 px, logs), the whole screen on phones. Only the look:
 * whether it is modal, and what closes it, is its owner's.
 */
export function DrawerFrame({
  title,
  mark,
  aside,
  subtitle,
  buttons,
  onClose,
  closeLabel = 'Close',
  wide = false,
  children,
  ...rest
}: {
  title: string;
  /** Before the title (a kind). */
  mark?: ReactNode;
  /** Beside the title: pills, a scope. */
  aside?: ReactNode;
  subtitle?: ReactNode;
  /** Icon buttons before ✕ ({@link FRAME_BUTTON}). */
  buttons?: ReactNode;
  onClose: () => void;
  closeLabel?: string;
  wide?: boolean;
  /** The scrolling body and, under it, a footer that stays in view. */
  children: ReactNode;
} & Omit<ComponentProps<'aside'>, 'title' | 'className' | 'children'>) {
  return (
    <aside
      {...rest}
      className={`fixed inset-y-0 right-0 z-40 flex max-w-full flex-col border-l border-bd bg-s1 text-tx shadow-xl outline-none max-md:inset-0 max-md:w-full max-md:border-l-0 ${
        wide ? 'w-[520px]' : 'w-[420px]'
      }`}
    >
      <header className="flex shrink-0 items-start gap-1 border-b border-bd py-2 pr-2 pl-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1 py-[5px] max-md:py-[11px]">
          <div className="flex min-w-0 items-center gap-2">
            {mark}
            <h2 className={`${TITLE} truncate`} title={title}>
              {title}
            </h2>
            {aside}
          </div>
          {subtitle ? <p className="text-[12px] text-tx2">{subtitle}</p> : null}
        </div>
        {buttons}
        <CloseButton label={closeLabel} onClose={onClose} />
      </header>
      {children}
    </aside>
  );
}
