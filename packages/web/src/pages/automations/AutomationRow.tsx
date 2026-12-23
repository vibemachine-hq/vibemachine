/**
 * The pieces of the Automation tab (VM-1445, design VM-1426 artboard 07; DESIGN `AutomationSection`/`AutomationRow`):
 * a section header (title, count, its add buttons) over a card of one-line rows — icon, name + summary, trigger, last
 * run, a switch or Run, ⋮ with the rest. Pipelines, rules, schedules and runbooks use them; Settings › Automations too.
 */
import { MoreVertical } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Card } from '../../ui/kit.js';
import { ROW, rowProps } from '../../ui/rowlink.js';
import { useBackCloses } from '../../ui/backClose.js';

export interface RowMenuItem {
  label: string;
  onSelect: () => void;
  /** Its accessible name when the label alone is ambiguous ("Edit nightly"). */
  aria?: string;
  danger?: boolean;
  disabled?: boolean;
}

/** A section: header (h2 title, count, actions on the right), then its rows in a card or one empty line. */
export function AutomationSection({
  id,
  title,
  count,
  actions,
  empty,
  dialog,
  children,
}: {
  /** The region's accessible name stays the title ("Pipelines", "Automations", "Schedules", "Runbooks"). */
  id: string;
  title: string;
  /** "2 · this project", "0 · times in UTC". */
  count: ReactNode;
  actions?: ReactNode;
  /** The one-line empty state (with its add action) when there are no rows. */
  empty?: ReactNode;
  /**
   * The section's add/edit dialog: mounted with or without rows (VM-1815: inside `children` it never opened from the
   * empty state, which replaces them).
   */
  dialog?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label={id}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        <span className="text-[12px] text-tx3">{count}</span>
        {actions ? <span className="ml-auto flex flex-wrap gap-2">{actions}</span> : null}
      </div>
      {empty ? (
        <Card>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-3 text-[13px] text-tx2">
            {empty}
          </div>
        </Card>
      ) : (
        children
      )}
      {dialog}
    </section>
  );
}

/** The rows of a section, one card. */
export function AutomationRows({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Card className="min-w-0">
      <ul className="flex min-w-0 flex-col divide-y divide-bd" aria-label={label}>
        {children}
      </ul>
    </Card>
  );
}

/**
 * One automation on one line at 1280 (icon · name + summary · trigger · last · actions ⋮); phones stack name, trigger
 * and last, the actions stay on the first line.
 */
export function AutomationRow({
  icon,
  name,
  summary,
  trigger,
  last,
  actions,
  menu,
  menuLabel,
  off = false,
  label,
  extra,
  children,
  opens = false,
}: {
  icon: ReactNode;
  name: ReactNode;
  summary?: ReactNode;
  trigger: ReactNode;
  last: ReactNode;
  actions?: ReactNode;
  menu: readonly RowMenuItem[];
  /** The ⋮ button's name: "nightly: edit, delete". */
  menuLabel: string;
  /** Disabled: dimmed. */
  off?: boolean;
  /** The row's accessible name ("Rule nightly"). */
  label: string;
  /** A line under the row (a failure, details). */
  extra?: ReactNode;
  /** Its dialogs. */
  children?: ReactNode;
  /** A click on the row's empty space follows its `RowLink` (the name; task 534 pattern, VM-1253). */
  opens?: boolean;
}) {
  return (
    <li
      aria-label={label}
      {...(opens ? rowProps() : {})}
      className={`flex min-w-0 flex-col gap-1 px-4 py-2 max-md:px-3 ${off ? 'opacity-70' : ''} ${opens ? ROW : ''}`}
    >
      <div className="grid min-w-0 grid-cols-[16px_minmax(0,1.5fr)_minmax(0,1.1fr)_minmax(0,0.7fr)_auto] items-center gap-x-3 text-[13px] max-md:grid-cols-[16px_minmax(0,1fr)_auto] max-md:gap-y-0.5">
        <span className="flex text-tx3 max-md:row-span-3 max-md:self-start max-md:pt-1">{icon}</span>
        <span className="flex min-w-0 flex-col">
          <span className="min-w-0 font-semibold break-words md:truncate">{name}</span>
          {summary ? <span className="min-w-0 truncate text-[12px] text-tx2">{summary}</span> : null}
        </span>
        <span className="min-w-0 text-[12px] break-words text-tx2 max-md:col-start-2 max-md:row-start-2">
          {trigger}
        </span>
        <span className="min-w-0 text-[12px] text-tx3 max-md:col-start-2 max-md:row-start-3">{last}</span>
        <span className="flex shrink-0 items-center justify-end gap-1.5 max-md:col-start-3 max-md:row-start-1">
          {actions}
          <RowMenu items={menu} label={menuLabel} />
        </span>
      </div>
      {extra ? <div className="min-w-0 pl-7 text-[12px] break-words">{extra}</div> : null}
      {children}
    </li>
  );
}

/** The ⋮ menu of a row. */
export function RowMenu({ items, label }: { items: readonly RowMenuItem[]; label: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useBackCloses(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as globalThis.Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={box} className="relative shrink-0">
      <button
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex size-7 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
      >
        <MoreVertical size={15} aria-hidden="true" />
      </button>
      {open ? (
        <div role="menu" className="absolute right-0 z-30 mt-1 w-56 rounded-lg border border-bd bg-s1 py-1 shadow-xl">
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              aria-label={it.aria}
              disabled={it.disabled}
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
              className={`flex min-h-9 w-full items-center px-3 text-start text-[13px] hover:bg-s2 disabled:opacity-50 max-md:min-h-11 ${
                it.danger ? 'text-red' : ''
              }`}
            >
              {it.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A small secondary button of a row (Run, Run…). */
export const ROW_BUTTON =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2 text-[12px] text-tx hover:bg-s3 disabled:opacity-50 max-md:h-11';
