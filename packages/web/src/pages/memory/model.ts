/**
 * Memory tab model (task 69): URL filters (kind chip, full-text `q`, superseded toggle, selected entry), the list
 * query, and the entry form (tags as comma-separated text).
 */
import type { Memory } from '@vibem/shared';

export const KIND_CHIPS = [
  { kind: null, label: 'All' },
  { kind: 'state', label: 'State' },
  { kind: 'decision', label: 'Decisions' },
  { kind: 'fact', label: 'Facts' },
  { kind: 'run_summary', label: 'Run summaries' },
  { kind: 'note', label: 'Notes' },
] as const;
export type MemoryKindKey = 'state' | 'decision' | 'fact' | 'run_summary' | 'note';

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
  kind: MemoryKindKey | null;
  q: string;
  superseded: boolean;
}

export function parseMemoryFilter(params: URLSearchParams): MemoryFilter {
  const k = params.get('kind');
  return {
    kind: KIND_CHIPS.some((c) => c.kind === k) ? (k as MemoryKindKey) : null,
    q: params.get('q') ?? '',
    superseded: params.get('superseded') === '1',
  };
}

export const MEMORY_PAGE = 50;

export function memoryListQuery(f: MemoryFilter, cursor?: string): Record<string, unknown> {
  return {
    limit: MEMORY_PAGE,
    ...(f.kind ? { kind: f.kind } : {}),
    ...(f.q.trim() ? { q: f.q.trim() } : {}),
    ...(f.superseded ? { include_superseded: true } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

export const memoryListKey = (projectId: string, f: MemoryFilter) =>
  ['memory', 'list', projectId, f.kind, f.q.trim(), f.superseded] as const;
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
}

export function formOf(m: Memory | null): EntryForm {
  return {
    kind: m && (WRITABLE_KINDS as readonly string[]).includes(m.kind) ? (m.kind as EntryForm['kind']) : 'decision',
    title: m?.title ?? '',
    body: m?.body ?? '',
    tags: m?.tags.join(', ') ?? '',
  };
}

/** Changed fields of an edit (PATCH sends only these). */
export function patchOf(m: Memory, f: EntryForm): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (f.title.trim() !== m.title) out['title'] = f.title.trim();
  if (f.body !== m.body) out['body'] = f.body;
  const tags = parseTags(f.tags);
  if (tags.join(',') !== m.tags.join(',')) out['tags'] = tags;
  return out;
}
