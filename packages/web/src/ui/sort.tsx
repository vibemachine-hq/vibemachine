/**
 * Sortable tables (task VM-1015, DESIGN §4 `SortHeader`): a click on a column header sorts by it, a second click turns
 * the direction; the sort lives in the URL (`?sort=status`, `?sort=-time`: `-` = descending) so it survives reloads and
 * links. Default everywhere: time, newest first (no parameter). Status columns sort by a meaningful order — live work
 * first, then queued, review, failed/stopped, finished last — not alphabetically.
 */
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { SCROLL_FADE } from './kit.js';

export type SortDir = 'asc' | 'desc';
export interface Sort {
  key: string;
  dir: SortDir;
}

/** The default sort of every table: by time, newest first. */
export const DEFAULT_SORT: Sort = { key: 'time', dir: 'desc' };

/**
 * Rank of a status for sorting (ascending = live work first): running/starting/waiting/in progress → queued/ready →
 * review → failed/stopped → succeeded/done; unknown statuses between review and failed.
 */
const RANKS: [number, readonly string[]][] = [
  [0, ['running', 'starting', 'waiting', 'in_progress', 'active', 'live', 'restarting', 'paused', 'idle']],
  [1, ['queued', 'ready', 'pending', 'created', 'backlog', 'limited', 'yielded', 'blocked']],
  [2, ['review', 'verified', 'open']],
  [4, ['failed', 'stopped', 'lost', 'error', 'cancelled', 'dead', 'exited', 'expired', 'rejected']],
  [5, ['succeeded', 'done', 'resolved', 'closed', 'completed', 'merged']],
];
const RANK = new Map(RANKS.flatMap(([r, list]) => list.map((s) => [s, r] as const)));
export function statusRank(status: string | null | undefined): number {
  return status ? (RANK.get(status) ?? 3) : 6;
}

/** `status` → asc, `-time` → desc; anything else (or a key not offered) → the fallback. */
export function parseSort(raw: string | null, keys: readonly string[], fallback: Sort = DEFAULT_SORT): Sort {
  if (!raw) return fallback;
  const desc = raw.startsWith('-');
  const key = desc ? raw.slice(1) : raw;
  return keys.includes(key) ? { key, dir: desc ? 'desc' : 'asc' } : fallback;
}

export function formatSort(s: Sort, fallback: Sort = DEFAULT_SORT): string | null {
  if (s.key === fallback.key && s.dir === fallback.dir) return null;
  return `${s.dir === 'desc' ? '-' : ''}${s.key}`;
}

/** The next sort after a click on `key`: the other direction on the current column, else the column's first one. */
export function nextSort(current: Sort, key: string, first: SortDir): Sort {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: first };
}

export type SortValue = string | number | null | undefined;
/** How each column sorts a row: a value (strings by locale, numbers, ISO times as strings); null/undefined last. */
export type SortColumns<T> = Record<string, { value: (row: T) => SortValue; first?: SortDir }>;

/** Rows sorted by `sort` (stable; empty values last in both directions). */
export function sortRows<T>(rows: readonly T[], sort: Sort, columns: SortColumns<T>): T[] {
  const col = columns[sort.key];
  if (!col) return [...rows];
  const sign = sort.dir === 'asc' ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i, v: col.value(row) }))
    .sort((a, b) => {
      const an = a.v === null || a.v === undefined || a.v === '';
      const bn = b.v === null || b.v === undefined || b.v === '';
      if (an || bn) return an === bn ? a.i - b.i : an ? 1 : -1;
      const c =
        typeof a.v === 'number' && typeof b.v === 'number'
          ? a.v - b.v
          : String(a.v).localeCompare(String(b.v), undefined, { numeric: true });
      return c === 0 ? a.i - b.i : c * sign;
    })
    .map((x) => x.row);
}

/**
 * A table's sort in the URL: `param` (default `sort`; tables sharing a page take their own) parsed against its columns.
 * Each column's first click sorts by its `first` direction (default: descending for `time`, ascending otherwise).
 */
export function useTableSort<T>(columns: SortColumns<T>, opts: { param?: string; fallback?: Sort } = {}) {
  const param = opts.param ?? 'sort';
  const fallback = opts.fallback ?? DEFAULT_SORT;
  const [params, setParams] = useSearchParams();
  const sort = parseSort(params.get(param), Object.keys(columns), fallback);
  const toggle = (key: string) => {
    const first = columns[key]?.first ?? (key === 'time' ? 'desc' : 'asc');
    const next = new URLSearchParams(params);
    const v = formatSort(nextSort(sort, key, first), fallback);
    if (v === null) next.delete(param);
    else next.set(param, v);
    setParams(next, { replace: true });
  };
  return { sort, toggle, sorted: (rows: readonly T[]) => sortRows(rows, sort, columns) };
}

/** A header cell that sorts its table: `aria-sort`, a button with the label and an arrow (dim when not sorted by it). */
export function SortTh({
  label,
  k,
  sort,
  onSort,
  className = '',
  right = false,
  title,
}: {
  label: ReactNode;
  k: string;
  sort: Sort;
  onSort: (key: string) => void;
  className?: string;
  right?: boolean;
  title?: string;
}) {
  const active = sort.key === k;
  const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th
      className={className}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      {...(title ? { title } : {})}
    >
      <SortButton label={label} active={active} Icon={Icon} right={right} onClick={() => onSort(k)} />
    </th>
  );
}

/**
 * The same control for grid lists (a header row of spans, not a table): the sort state is told in the button's text
 * (`data-sort` for tests) since `aria-sort` belongs to table headers only.
 */
export function SortCell({
  label,
  k,
  sort,
  onSort,
  className = '',
  right = false,
}: {
  label: ReactNode;
  k: string;
  sort: Sort;
  onSort: (key: string) => void;
  className?: string;
  right?: boolean;
}) {
  const active = sort.key === k;
  const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <span className={className} data-sort={active ? sort.dir : 'none'}>
      <SortButton label={label} active={active} Icon={Icon} right={right} onClick={() => onSort(k)}>
        {active ? (
          <span className="sr-only">{sort.dir === 'asc' ? ', sorted ascending' : ', sorted descending'}</span>
        ) : null}
      </SortButton>
    </span>
  );
}

/**
 * The sort control of a card list (VM-1129: lists without a header row — Memory, Milestones, History versions, Jobs
 * cards on phones): "Sort" and one `SortCell` per field in one small row (VM-1240: it never wraps a field onto a 44 px
 * row of its own on a phone; a row too long for the screen scrolls sideways with the edge fade); the same URL state and
 * toggling as a header.
 */
export function SortBar({
  fields,
  sort,
  onSort,
  className = '',
  label = 'Sort',
}: {
  fields: readonly { k: string; label: string }[];
  sort: Sort;
  onSort: (key: string) => void;
  className?: string;
  label?: string;
}) {
  return (
    <div
      role="group"
      aria-label={`${label} by`}
      className={`flex min-w-0 items-center gap-x-3 overflow-x-auto text-[12px] whitespace-nowrap text-tx3 max-md:gap-x-2.5 max-md:[&_button]:min-h-11 [&>*]:shrink-0 ${SCROLL_FADE} ${className}`}
    >
      <span aria-hidden="true">{label}</span>
      {fields.map((f) => (
        <SortCell key={f.k} label={f.label} k={f.k} sort={sort} onSort={onSort} />
      ))}
    </div>
  );
}

function SortButton({
  label,
  active,
  Icon,
  right,
  onClick,
  children,
}: {
  label: ReactNode;
  active: boolean;
  Icon: typeof ArrowUp;
  right: boolean;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded hover:text-tx ${right ? 'flex-row-reverse text-right' : 'text-start'} ${active ? 'text-tx' : ''}`}
    >
      {label}
      {children}
      <Icon size={12} aria-hidden="true" className={active ? '' : 'opacity-40'} />
    </button>
  );
}
