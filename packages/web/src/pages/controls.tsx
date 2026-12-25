/**
 * Small controls used by the Nodes and Accounts screens (DESIGN §4): `Tag`, `Segmented`, a read-only `Switch`,
 * buttons, a confirm `Dialog` and a list editor for `key=value` strings (labels, taints, work windows).
 */
import { X } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { DialogFrame, type DialogSize } from '../ui/frames.js';
import { useTypedText } from '../ui/typedText.js';
import { rovingTabIndexes } from '../ui/ariaKeys.js';
import { errorMessage } from '../lib/api.js';
import { ErrorLine } from '../ui/kit.js';

export { AREA, INPUT } from '../ui/fields.js';

/** Mono 11 px on s3 — labels; taints in orange text. Optional remove button. */
export function Tag({
  children,
  taint = false,
  onRemove,
  removeLabel,
}: {
  children: ReactNode;
  taint?: boolean;
  onRemove?: (() => void) | undefined;
  removeLabel?: string;
}) {
  return (
    <span
      className={`inline-flex max-w-full min-w-0 items-center gap-1 rounded bg-s3 px-1.5 font-mono text-[11px] leading-[18px] ${
        taint ? 'text-ac' : 'text-tx2'
      }`}
    >
      <span className="truncate">{children}</span>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          aria-label={removeLabel ?? 'Remove'}
          className="-mr-0.5 inline-flex shrink-0 items-center rounded text-tx3 hover:text-tx"
        >
          <X size={11} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}

/**
 * The pick to send when a save ended: the last one made during it, unless it is the one just sent (saved, or refused:
 * never retried) or already the value.
 */
export function nextPick<T extends string>(picked: T | null, sent: T | null, value: T | undefined): T | null {
  return picked === null || picked === sent || picked === value ? null : picked;
}

/**
 * Segmented control (radio group semantics). `labels` overrides the shown text of options (default: the value).
 * As wide as its options, never wider (VM-249, DESIGN §4): `w-fit` keeps a flex column or grid parent from stretching
 * it with empty space after the last option, `max-w-full` lets long labels wrap inside their segment instead of
 * pushing the page sideways. `fill` spans the full width on phones with equal segments — only for options that split
 * it evenly (DESIGN §4, VM-623: run tabs, the runs status filter). Both states use the same weight, so switching never
 * changes a segment's width (VM-623).
 *
 * A choice that saves at once passes `saving`, not `disabled`, while its save runs (VM-2531): a browser drops the focus
 * of a disabled button, so the next arrow key did nothing. The options stay usable: the pick shows at once, and one
 * made during the save goes out when it ended (`nextPick`). The save should end only once `value` is fresh.
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled = false,
  saving = false,
  labels,
  nowrap = false,
  fill = false,
  unavailable,
}: {
  value: T | undefined;
  options: readonly T[];
  onChange: (v: T) => void;
  label: string;
  disabled?: boolean;
  /** The last pick is being saved. */
  saving?: boolean;
  /** Options shown but not choosable right now, with the reason (their title; VM-1251). */
  unavailable?: Partial<Record<T, string>>;
  labels?: Partial<Record<T, ReactNode>>;
  /** Labels on one line (inside a horizontally scrolling strip). */
  nowrap?: boolean;
  /** Full width with equal segments on phones. */
  fill?: boolean;
}) {
  const [picked, setPicked] = useState<T | null>(null);
  const sent = useRef<T | null>(null);
  const shown = saving && picked !== null ? picked : value;
  const send = (o: T) => {
    sent.current = o;
    onChange(o);
  };
  const saveEnded = useEffectEvent(() => {
    const next = nextPick(picked, sent.current, value);
    sent.current = null;
    setPicked(next);
    if (next !== null) send(next);
  });
  const wasSaving = useRef(false);
  useEffect(() => {
    if (wasSaving.current && !saving) saveEnded();
    wasSaving.current = saving;
  }, [saving]);
  const choose = (o: T) => {
    if (o === shown) return;
    setPicked(o);
    if (!saving) send(o);
  };
  // One Tab stop; the arrow keys move between the options (ui/ariaKeys.ts, VM-2053).
  const stops = rovingTabIndexes(
    options.map((o) => o === shown),
    options.map((o) => !disabled && unavailable?.[o] === undefined),
  );
  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-busy={saving || undefined}
      className={`inline-flex w-fit max-w-full rounded-md border border-bd bg-s2 p-0.5 max-md:p-px ${fill ? 'max-md:flex max-md:w-full' : ''}`}
    >
      {options.map((o, i) => (
        <button
          key={o}
          type="button"
          role="radio"
          aria-checked={o === shown}
          tabIndex={stops[i]}
          disabled={disabled || unavailable?.[o] !== undefined}
          title={unavailable?.[o]}
          onClick={() => choose(o)}
          className={`min-h-[26px] min-w-16 rounded px-3 py-0.5 text-[12px] leading-4 font-medium ${nowrap ? 'whitespace-nowrap' : ''} disabled:opacity-60 max-md:min-h-11 ${
            fill ? 'max-md:min-w-0 max-md:flex-1 max-md:px-1' : ''
          } ${o === shown ? 'bg-s3 text-tx' : 'text-tx2 hover:text-tx'}`}
        >
          {labels?.[o] ?? o}
        </button>
      ))}
    </div>
  );
}

/** 34×20 switch showing a state (read-only here: device expose/exclusive are changed in a later task). */
export function Switch({ on, label }: { on: boolean; label: string }) {
  return (
    <span
      role="switch"
      aria-checked={on}
      aria-readonly="true"
      aria-label={label}
      className="vm-switch-track relative inline-block h-5 w-[34px] shrink-0 rounded-full opacity-80"
      data-off={on ? undefined : ''}
      style={{ background: on ? 'var(--ac)' : 'var(--sw-off, var(--s3))' }}
    >
      <span
        className="vm-switch-knob absolute top-0.5 size-4 rounded-full bg-s1 shadow"
        data-off={on ? undefined : ''}
        style={{ left: on ? 16 : 2, transition: 'left 120ms' }}
      />
    </span>
  );
}

/**
 * Interactive 34×20 switch (DESIGN `Switch`: MCP per mode, enable). One that saves at once passes `saving`, not
 * `disabled`, while its save runs (VM-2978): a browser drops the focus of a disabled button. It looks and acts disabled
 * meanwhile (a press is ignored: the next save needs the fresh version) but keeps the focus.
 */
export function Toggle({
  on,
  label,
  onChange,
  disabled = false,
  saving = false,
  danger = false,
}: {
  on: boolean;
  label: string;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  /** The last change is being saved. */
  saving?: boolean;
  /** Red when on (Danger zone switches, task 386). */
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      aria-disabled={saving || undefined}
      aria-busy={saving || undefined}
      onClick={(e) => {
        // Not to a label around it either: that would press the switch again.
        if (saving) e.preventDefault();
        else onChange(!on);
      }}
      className="relative inline-flex h-8 w-[34px] shrink-0 items-center disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-md:h-11"
    >
      <span
        className="vm-switch-track relative block h-5 w-[34px] rounded-full"
        data-off={on ? undefined : ''}
        style={{
          background: on ? (danger ? 'var(--red)' : 'var(--ac)') : 'var(--sw-off, var(--s3))',
          boxShadow: danger && !on ? 'inset 0 0 0 1px color-mix(in srgb, var(--red) 55%, transparent)' : undefined,
          transition: 'background 120ms',
        }}
      >
        <span
          className="vm-switch-knob absolute top-0.5 size-4 rounded-full bg-s1 shadow"
          data-off={on ? undefined : ''}
          style={{ left: on ? 16 : 2, transition: 'left 120ms' }}
        />
      </span>
    </button>
  );
}

const BTN = {
  primary: 'bg-ac text-ac-tx font-semibold hover:opacity-90',
  secondary: 'border border-bd bg-s2 text-tx hover:bg-s3',
  danger: 'border border-red text-red hover:bg-[color-mix(in_srgb,var(--red)_10%,transparent)]',
} as const;

/** The look of a {@link Button} for a link: the next step may be a page instead of an action (VM-2817). */
export function buttonLook(kind: keyof typeof BTN = 'secondary'): string {
  return `inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 text-[12px] max-md:h-11 ${BTN[kind]}`;
}

export function Button({
  kind = 'secondary',
  children,
  onClick,
  disabled,
  title,
  type = 'button',
  label,
  square = false,
  pressed,
  className = '',
}: {
  kind?: keyof typeof BTN;
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  type?: 'button' | 'submit';
  label?: string;
  /** Icon-only: a 32 px square on desktop (tables with several row actions, task 396); 44 px tall on phones. */
  square?: boolean;
  /** A switch (`aria-pressed`): grey with a frame while on, like a chosen chip (VM-2810). */
  pressed?: boolean;
  /** Extra classes (e.g. `max-w-full` for a button with a long label in a wrapping row, VM-1083). */
  className?: string;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={label}
      aria-pressed={pressed}
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md text-[12px] disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11 ${square ? 'w-8 px-0 max-md:w-11' : 'px-3'} ${pressed ? 'border border-tx3 bg-s3 font-semibold text-tx' : BTN[kind]} ${className}`}
    >
      {children}
    </button>
  );
}

/**
 * A dialog in the shared frame ({@link DialogFrame}: sizes, phones); Escape, Back, the scrim or ✕ closes it, after a
 * question when that would lose typed text (VM-2585). A button of `actions` (Cancel) closes without one.
 */
export function Dialog({
  title,
  children,
  onClose,
  actions,
  error,
  size = 'question',
  anchor = 'center',
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  actions: ReactNode;
  /** Between the body and the buttons, in view however long the body is. */
  error?: ReactNode;
  /** `question`: up to two fields; `form`: more; `wide`: logs, previews and lists. */
  size?: DialogSize;
  /** `top`: the top edge stays put while the body changes height, instead of re-centring and jumping (VM-703). */
  anchor?: 'center' | 'top';
}) {
  const box = useRef<HTMLDivElement>(null);
  const typed = useTypedText(box);
  const [asking, setAsking] = useState(false);
  const requestClose = () => {
    if (typed.unsaved()) setAsking(true);
    else onClose();
  };
  return (
    <>
      {/* `contents`: the element whose typed text is watched, without a box of its own. */}
      <div ref={box} className="contents">
        <DialogFrame title={title} size={size} anchor={anchor} onClose={requestClose} error={error} actions={actions}>
          {children}
        </DialogFrame>
      </div>
      {asking ? (
        <DiscardQuestion
          what="what you typed"
          onKeep={() => setAsking(false)}
          onDiscard={() => {
            setAsking(false);
            onClose();
          }}
        />
      ) : null}
    </>
  );
}

/**
 * The question before a delete that nothing brings back (DESIGN §6, VM-2649): `children` name the object and what is
 * lost, `action` is the red button. A failure shows in the dialog, which stays open.
 */
export function ConfirmDialog({
  title,
  action,
  pending,
  error,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  action: string;
  pending: boolean;
  error: unknown;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={pending} onClick={onConfirm}>
            {action}
          </Button>
        </>
      }
    >
      <div className="[overflow-wrap:anywhere]">{children}</div>
      {error ? <ErrorLine className="mt-2 text-[12px]">{errorMessage(error)}</ErrorLine> : null}
    </Dialog>
  );
}

/** The question itself; Escape, ✕ and a click beside it keep the input. */
export function DiscardQuestion({
  what,
  onKeep,
  onDiscard,
}: {
  what: string;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  return (
    <Dialog
      title={`Discard ${what}?`}
      onClose={onKeep}
      actions={
        <>
          <Button onClick={onKeep}>Keep editing</Button>
          <Button kind="danger" onClick={onDiscard}>
            Discard
          </Button>
        </>
      }
    >
      <p>What you entered is not saved and will be lost.</p>
    </Dialog>
  );
}

/**
 * Editable list of strings shown as tags with an add field. `validate` returns an error message or null; `onSave`
 * receives the whole new list.
 */
export function TagListEditor({
  items,
  placeholder,
  taint = false,
  validate,
  onSave,
  busy,
  label,
}: {
  items: string[];
  placeholder: string;
  taint?: boolean;
  validate: (v: string, items: string[]) => string | null;
  onSave: (next: string[]) => void;
  busy: boolean;
  label: string;
}) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const v = draft.trim();
    if (!v) return;
    const err = validate(v, items);
    setError(err);
    if (err) return;
    setDraft('');
    onSave([...items, v]);
  };
  return (
    <div className="min-w-0">
      <div className="flex min-h-6 flex-wrap gap-1.5">
        {items.length === 0 ? <span className="text-[12px] text-tx3">none</span> : null}
        {items.map((t) => (
          <Tag
            key={t}
            taint={taint}
            removeLabel={`Remove ${t}`}
            onRemove={busy ? undefined : () => onSave(items.filter((x) => x !== t))}
          >
            {t}
          </Tag>
        ))}
      </div>
      <form
        className="mt-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={placeholder}
          aria-label={label}
          className="h-8 min-w-0 flex-1 rounded-md border border-bd bg-s1 px-2 font-mono text-[12px] placeholder:text-tx3 hover:border-tx3 max-md:h-11"
        />
        <Button type="submit" disabled={busy || !draft.trim()}>
          Add
        </Button>
      </form>
      {error ? <ErrorLine className="mt-1 text-[12px]">{error}</ErrorLine> : null}
    </div>
  );
}

/** A label/value grid row used in detail cards. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[120px_minmax(0,1fr)] items-start gap-3 py-1 text-[13px] max-md:grid-cols-1 max-md:gap-0.5">
      <span className="text-tx3">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
