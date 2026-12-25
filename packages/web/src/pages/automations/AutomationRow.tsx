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
  /** Why it is disabled, in sight under the label. */
  reason?: string | null | undefined;
}

/** A section: header (h2 title, count, actions on the right), then its rows in a card or one empty line. */
export function AutomationSection({
  id,
  title,
  count,
  actions,
  empty,
  page,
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
  /** The section is the whole page or tab and has no rows: its `EmptyState`, in place of header and rows (VM-2742). */
  page?: ReactNode;
  /**
   * The section's add/edit dialog: mounted with or without rows (VM-1815: inside `children` it never opened from the
   * empty state, which replaces them).
   */
  dialog?: ReactNode;
  children?: ReactNode;
}) {
  if (page) {
    return (
      <section className="flex min-w-0 flex-col gap-2" aria-label={id}>
        {page}
        {dialog}
      </section>
    );
  }
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label={id}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        <span className="text-[12px] text-tx3">{count}</span>
        {actions ? <span className="ml-auto flex flex-wrap gap-2">{actions}</span> : null}
      </div>
      {empty ? (
        <Card>
          <div className="flex min-w-0 flex-wrap items-center gap-2 px-4 py-3 text-[13px] text-tx3 [&>span]:min-w-0 [&>span]:flex-[1_1_20rem] max-md:[&>span]:basis-full">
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
 * The row grid (VM-2761). Every row is its own grid, so the last and the action column have fixed widths and the columns
 * of all sections stand below each other: 190 px holds "next Mon 28 Dec, 09:00" and "last succeeded 20 h ago" on a line
 * each (VM-2791), 132 px the widest actions (switch, Run, ⋮). Phone: name, trigger, last stacked beside the actions.
 * From 768 px: name and actions, below them trigger and last. Wide: one line — from 1024 px, or from 1280 px beside the
 * settings menu (`narrow`).
 */
const GRID = {
  row: 'grid min-w-0 grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 text-[13px] md:grid-cols-[16px_minmax(0,1.1fr)_minmax(0,1fr)_132px] md:gap-y-1',
  icon: 'col-[1/2] row-[1/4] flex self-start pt-1 text-tx3 md:row-[1/2] md:self-center md:pt-0',
  name: 'col-[2/3] row-[1/2] flex min-w-0 flex-col md:col-[2/4]',
  trigger: 'col-[2/3] row-[2/3] min-w-0 text-[12px] break-words text-tx2',
  last: 'col-[2/3] row-[3/4] min-w-0 text-[12px] text-tx3 md:col-[3/5] md:row-[2/3]',
  actions: 'col-[3/4] row-[1/2] flex shrink-0 items-center justify-end gap-1.5 md:col-[4/5]',
};
const ONE_LINE = {
  row: 'lg:grid-cols-[16px_minmax(0,1.5fr)_minmax(0,1.1fr)_190px_132px]',
  name: 'lg:col-[2/3]',
  trigger: 'lg:col-[3/4] lg:row-[1/2]',
  last: 'lg:col-[4/5] lg:row-[1/2]',
  actions: 'lg:col-[5/6]',
};
const ONE_LINE_NARROW = {
  row: 'xl:grid-cols-[16px_minmax(0,1.5fr)_minmax(0,1.1fr)_190px_132px]',
  name: 'xl:col-[2/3]',
  trigger: 'xl:col-[3/4] xl:row-[1/2]',
  last: 'xl:col-[4/5] xl:row-[1/2]',
  actions: 'xl:col-[5/6]',
};

/**
 * One automation on one line at 1280 (icon · name + summary · trigger · last · actions ⋮), on two below 1024 px; phones
 * stack name, trigger and last, the actions stay on the first line.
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
  narrow = false,
}: {
  icon: ReactNode;
  name: ReactNode;
  summary?: ReactNode;
  trigger: ReactNode;
  last: ReactNode;
  actions?: ReactNode;
  /** The ⋮ menu; empty = no ⋮ button. */
  menu: readonly RowMenuItem[];
  /** The ⋮ button's name: "nightly: edit, delete". */
  menuLabel: string;
  /** Disabled: its text is dimmed, never the menu, switch and buttons. */
  off?: boolean;
  /** The row's accessible name ("Rule nightly"). */
  label: string;
  /** A line under the row (a failure, details). */
  extra?: ReactNode;
  /** Its dialogs. */
  children?: ReactNode;
  /** A click on the row's empty space follows its `RowLink` (the name; task 534 pattern, VM-1253). */
  opens?: boolean;
  /** Beside the settings menu: one line only from 1280 px. */
  narrow?: boolean;
}) {
  const wide = narrow ? ONE_LINE_NARROW : ONE_LINE;
  // Only the text: on the whole row it made the open ⋮ menu see-through and the switch look disabled (VM-2791).
  const fade = off ? 'opacity-70' : '';
  return (
    <li
      aria-label={label}
      {...(opens ? rowProps() : {})}
      className={`flex min-w-0 flex-col gap-1 px-4 py-2 max-md:px-3 ${opens ? ROW : ''}`}
    >
      <div className={`${GRID.row} ${wide.row}`}>
        <span className={`${GRID.icon} ${fade}`}>{icon}</span>
        <span className={`${GRID.name} ${wide.name} ${fade}`}>
          <span className="min-w-0 font-semibold break-words md:truncate">{name}</span>
          {summary ? <span className="min-w-0 truncate text-[12px] text-tx2">{summary}</span> : null}
        </span>
        <span className={`${GRID.trigger} ${wide.trigger} ${fade}`}>{trigger}</span>
        <span className={`${GRID.last} ${wide.last} ${fade}`}>{last}</span>
        <span className={`${GRID.actions} ${wide.actions}`}>
          {actions}
          {menu.length ? <RowMenu items={menu} label={menuLabel} /> : null}
        </span>
      </div>
      {extra ? <div className="min-w-0 pl-7 text-[12px] break-words">{extra}</div> : null}
      {children}
    </li>
  );
}

/** The menu's width (`w-56`) and a little air, px. */
const MENU_WIDTH = 232;

/** The ⋮ menu of a row. */
export function RowMenu({ items, label }: { items: readonly RowMenuItem[]; label: string }) {
  const [open, setOpen] = useState(false);
  // A ⋮ near the left edge (a wrapped phone header) opens to the right, else the menu leaves the screen (VM-2829).
  const [fromLeft, setFromLeft] = useState(false);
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
        onClick={() => {
          setFromLeft((box.current?.getBoundingClientRect().right ?? MENU_WIDTH) < MENU_WIDTH);
          setOpen((o) => !o);
        }}
        className="inline-flex size-7 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
      >
        <MoreVertical size={15} aria-hidden="true" />
      </button>
      {open ? (
        <div
          role="menu"
          className={`absolute z-30 mt-1 w-56 rounded-lg border border-bd bg-s1 py-1 shadow-xl ${fromLeft ? 'left-0' : 'right-0'}`}
        >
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
              className={`flex min-h-9 w-full flex-col items-start justify-center px-3 text-start text-[13px] hover:bg-s2 disabled:opacity-50 max-md:min-h-11 ${
                it.danger ? 'text-red' : ''
              }`}
            >
              {it.label}
              {it.disabled && it.reason ? <span className="text-[12px] text-tx2">{it.reason}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A small secondary button of a row (Run, Run…); on a phone its icon alone, 44 by 44 px like the ⋮ beside it. */
export const ROW_BUTTON =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2 text-[12px] text-tx hover:bg-s3 disabled:opacity-50 max-md:size-11 max-md:justify-center max-md:px-0';
