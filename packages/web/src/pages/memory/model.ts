/**
 * Memory tab model (task 69): URL filters (kind chips, full-text `q`, superseded and stale toggles, selected entry), the list
 * query, and the entry form (tags as comma-separated text). VM-1018: the kind chips toggle each kind (`?kinds=a,b`);
 * without a choice the page shows what matters — the project state, decisions and facts — and a search covers every
 * kind; run summaries and notes appear when their chip is on.
 */
import type { Memory, MemoryPruneRequest } from '@vibem/shared';
import { DEFAULT_SORT, type Sort, type SortColumns } from '../../ui/sort.js';

export type MemoryKindKey = 'state' | 'decision' | 'fact' | 'run_summary' | 'note';

export const KIND_CHIPS: readonly { kind: MemoryKindKey; label: string }[] = [
  { kind: 'state', label: 'State' },
  { kind: 'decision', label: 'Decisions' },
  { kind: 'fact', label: 'Facts' },
  { kind: 'run_summary', label: 'Summaries' },
  { kind: 'note', label: 'Notes' },
];
export const ALL_KINDS: readonly MemoryKindKey[] = KIND_CHIPS.map((c) => c.kind);
/** What the page shows without a choice (VM-1018): the state, decisions and facts. */
export const DEFAULT_KINDS: readonly MemoryKindKey[] = ['state', 'decision', 'fact'];

export const KIND_LABEL: Record<MemoryKindKey, string> = {
  state: 'state',
  decision: 'decision',
  fact: 'fact',
  run_summary: 'run summary',
  note: 'note',
};

/** Kinds the owner writes from the UI (run summaries come from runs, the state has its own editor). */
export const WRITABLE_KINDS = ['decision', 'fact', 'note'] as const;

export interface MemoryFilter {
  /** The kinds listed, in chip order (never empty). */
  kinds: MemoryKindKey[];
  /** The owner chose them (`?kinds=`, or an older `?kind=` link); else the defaults, or every kind while searching. */
  chosen: boolean;
  q: string;
  superseded: boolean;
  /** Also list stale entries (VM-1595). */
  stale: boolean;
  /** Only the facts due for review, soonest first (VM-1764, `?review=1`); the other filters are set aside. */
  review: boolean;
}

const inChipOrder = (kinds: Iterable<string>): MemoryKindKey[] => {
  const set = new Set(kinds);
  return ALL_KINDS.filter((k) => set.has(k));
};

export function parseMemoryFilter(params: URLSearchParams): MemoryFilter {
  const raw = params.get('kinds') ?? params.get('kind');
  const picked = raw ? inChipOrder(raw.split(',').map((k) => k.trim())) : [];
  const q = params.get('q') ?? '';
  const chosen = picked.length > 0;
  return {
    kinds: chosen ? picked : q.trim() ? [...ALL_KINDS] : [...DEFAULT_KINDS],
    chosen,
    q,
    superseded: params.get('superseded') === '1',
    stale: params.get('stale') === '1',
    review: params.get('review') === '1',
  };
}

/** The `kinds` URL value after a click on `kind`'s chip (null = back to the defaults). */
export function toggleKind(f: MemoryFilter, kind: MemoryKindKey): string | null {
  const next = f.kinds.includes(kind) ? f.kinds.filter((k) => k !== kind) : inChipOrder([...f.kinds, kind]);
  if (next.length === 0) return null;
  if (!f.q.trim() && next.join(',') === DEFAULT_KINDS.join(',')) return null;
  return next.join(',');
}

/** The `kinds` URL value of the All chip: every kind, or back to the defaults when every kind is already listed. */
export function allKinds(f: MemoryFilter): string | null {
  return f.kinds.length === ALL_KINDS.length ? null : ALL_KINDS.join(',');
}

/** The phone kind select's value (VM-1633): the defaults, every kind, one kind, or a chip mix made on a desktop. */
export function kindSelectValue(f: MemoryFilter): 'default' | 'all' | 'custom' | MemoryKindKey {
  if (!f.chosen) return f.q.trim() ? 'all' : 'default';
  if (f.kinds.length === ALL_KINDS.length) return 'all';
  if (f.kinds.length === 1) return f.kinds[0]!;
  if (f.kinds.join(',') === DEFAULT_KINDS.join(',')) return 'default';
  return 'custom';
}

/** The `kinds` URL value for a pick in the phone kind select (null = back to the defaults). */
export function kindsOfSelect(value: string): string | null {
  if (value === 'all') return ALL_KINDS.join(',');
  return (ALL_KINDS as readonly string[]).includes(value) ? value : null;
}

/**
 * The kinds the entry list holds: the current state is the pinned "Project state" row, so `state` entries (its
 * history) are listed only when State is the one kind chosen.
 */
export function listedKinds(f: MemoryFilter): MemoryKindKey[] {
  if (f.review) return ['fact'];
  if (f.kinds.length === 1 && f.kinds[0] === 'state') return ['state'];
  return f.kinds.filter((k) => k !== 'state');
}

export const MEMORY_PAGE = 50;

export function memoryListQuery(f: MemoryFilter, cursor?: string): Record<string, unknown> {
  if (f.review) return { limit: MEMORY_PAGE, review: true, ...(cursor ? { cursor } : {}) };
  return {
    limit: MEMORY_PAGE,
    ...(listedKinds(f).length ? { filter: { kind: listedKinds(f).join(',') } } : {}),
    ...(f.q.trim() ? { q: f.q.trim() } : {}),
    ...(f.superseded ? { include_superseded: true } : {}),
    ...(f.stale ? { include_stale: true } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

export const memoryListKey = (projectId: string, f: MemoryFilter) =>
  ['memory', 'list', projectId, listedKinds(f).join(','), f.q.trim(), f.superseded, f.stale, f.review] as const;
export const projectStateKey = (projectId: string) => ['memory', 'state', projectId] as const;

/** `a, B ,b` → `['a', 'b']` (the master lower-cases and de-duplicates too). */
export function parseTags(text: string): string[] {
  const out: string[] = [];
  for (const t of text.split(',')) {
    const tag = t.trim().toLowerCase();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

export interface EntryForm {
  kind: (typeof WRITABLE_KINDS)[number];
  title: string;
  body: string;
  tags: string;
  /** Lane id, '' = none (VM-2837). */
  lane: string;
  /** Last valid day (`YYYY-MM-DD`, UTC as the master counts it), '' = none. */
  until: string;
  /** The task whose end ends the entry: its key, or its id as stored; '' = none. Never together with `until`. */
  untilTask: string;
}

export function formOf(m: Memory | null): EntryForm {
  return {
    kind: m && (WRITABLE_KINDS as readonly string[]).includes(m.kind) ? (m.kind as EntryForm['kind']) : 'decision',
    title: m?.title ?? '',
    body: m?.body ?? '',
    tags: m?.tags.join(', ') ?? '',
    lane: m?.lane_id ?? '',
    until: m?.until?.slice(0, 10) ?? '',
    untilTask: m?.until_task_id ?? '',
  };
}

/** The form of an entry that replaces `m`: its text and lane; an expiry that has passed would retire it at once. */
export function successorForm(m: Memory | null, now = Date.now()): EntryForm {
  return { ...formOf(m), ...(expired(m, now) ? { until: '' } : {}), untilTask: '' };
}

const expiryOf = (f: Pick<EntryForm, 'until' | 'untilTask'>): string | null => f.until || f.untilTask.trim() || null;

/** `lane` and `until` of a new entry, only what is set. */
export function optionsOf(f: EntryForm): { lane?: string; until?: string } {
  const until = expiryOf(f);
  return { ...(f.lane ? { lane: f.lane } : {}), ...(until ? { until } : {}) };
}

/** Its last valid day has passed. */
export function expired(m: Pick<Memory, 'until'> | null, now = Date.now()): boolean {
  return Boolean(m?.until) && Date.parse(m!.until!) <= now;
}

const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
/** `31 Dec 2026`: the day an expiry names (the master ends it at midnight UTC). */
export const expiryDay = (iso: string): string => DAY.format(new Date(iso));

/** What an entry may replace: other current entries, never the project state. */
export function replaceable(items: readonly Memory[], id: string): Memory[] {
  return items.filter((m) => m.id !== id && m.kind !== 'state' && m.superseded_by === null);
}
export const candidatesKey = (projectId: string, kind: string, q: string) =>
  ['memory', 'candidates', projectId, q ? '' : kind, q] as const;

/** The choice of "Clean up…" (VM-2837); `days` as typed. */
export interface CleanUp {
  kind: MemoryKindKey;
  days: string;
  retired: boolean;
}
export const CLEAN_UP_KINDS: readonly { kind: MemoryKindKey; label: string }[] = [
  ...KIND_CHIPS.filter((c) => c.kind !== 'state'),
  { kind: 'state', label: 'Old versions of the project state' },
];
/** The request of a clean-up; null while the days are no whole number the master takes. */
export function cleanUpBody(c: CleanUp): Omit<MemoryPruneRequest, 'dry_run'> | null {
  const days = c.days.trim();
  if (days && !(/^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= 3650)) return null;
  return { kind: c.kind, ...(days ? { older_than_days: Number(days) } : {}), ...(c.retired ? { stale: true } : {}) };
}
export const cleanUpKey = (projectId: string, body: Omit<MemoryPruneRequest, 'dry_run'> | null) =>
  ['memory', 'clean-up', projectId, body] as const;

/** Changed fields of an edit (PATCH sends only these). */
export function patchOf(m: Memory, f: EntryForm): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (f.title.trim() !== m.title) out['title'] = f.title.trim();
  if (f.body !== m.body) out['body'] = f.body;
  const tags = parseTags(f.tags);
  if (tags.join(',') !== m.tags.join(',')) out['tags'] = tags;
  const was = formOf(m);
  if (f.lane !== was.lane) out['lane'] = f.lane || null;
  if (f.until !== was.until || f.untilTask.trim() !== was.untilTask) out['until'] = expiryOf(f);
  return out;
}

/**
 * Sort of the entry list (VM-1129, `?sort=`): newest first by default, a search keeps the server's best-match order
 * (`match`) unless a field is picked. Sorts the loaded pages; "Load more" adds older entries.
 */
export function memorySortFallback(q: string): Sort {
  return q.trim() ? { key: 'match', dir: 'asc' } : DEFAULT_SORT;
}

export function memorySortFields(q: string): { k: string; label: string }[] {
  return [
    ...(q.trim() ? [{ k: 'match', label: 'Best match' }] : []),
    { k: 'time', label: 'Created' },
    { k: 'title', label: 'Title' },
    { k: 'kind', label: 'Kind' },
  ];
}

/** `listed` = the entries in the server's order (the search rank with a query). */
export function memorySortColumns(listed: readonly Pick<Memory, 'id'>[], q: string): SortColumns<Memory> {
  const at = new Map(listed.map((m, i) => [m.id, i]));
  return {
    ...(q.trim() ? { match: { value: (m: Memory) => at.get(m.id) } } : {}),
    time: { value: (m) => m.created_at, first: 'desc' },
    title: { value: (m) => m.title.toLowerCase() },
    kind: { value: (m) => KIND_LABEL[m.kind as MemoryKindKey] ?? m.kind },
  };
}
