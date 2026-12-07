/**
 * Milestones model (task 64): order, progress and the status breakdown of a milestone's tasks (DESIGN
 * `MilestoneCard` / `SegmentedProgress`), form ↔ request bodies, reorder plans and the create / edit / check / delete
 * / reorder flows over the typed client (If-Match on every write). The milestone status is derived by the master
 * (SPEC §4.4: done when every non-cancelled task is done and the acceptance is checked), so "complete" here means
 * recording the acceptance check.
 */
import type { MilestoneCreate, MilestonePatch, MilestoneView, Task, TaskStatus } from '@vibem/shared';
import { api as defaultApi } from '../../lib/api.js';
import type { Tone } from '../../ui/kit.js';
import { sortRows, statusRank, type Sort, type SortColumns } from '../../ui/sort.js';

export type MilestoneClient = Pick<typeof defaultApi, 'ops'>;

const KEY_RE = /^M\d+$/;

/** `M2` → 2 (unknown shapes sort last). */
export function milestoneNumber(key: string): number {
  return KEY_RE.test(key) ? Number(key.slice(1)) : Number.MAX_SAFE_INTEGER;
}

/** List order of the master: `order`, then key. */
export function byOrder(a: MilestoneView, b: MilestoneView): number {
  return a.order - b.order || milestoneNumber(a.key) - milestoneNumber(b.key) || a.id.localeCompare(b.id);
}

export function sortMilestones(ms: readonly MilestoneView[]): MilestoneView[] {
  return [...ms].sort(byOrder);
}

/** A finished milestone (VM-1016): done on the master (every task done and the acceptance checked). */
export function isFinished(m: Pick<MilestoneView, 'status'>): boolean {
  return m.status === 'done';
}

/**
 * How the Milestones page lists them (VM-1016): `progress` (default) = open ones by share of done tasks, highest
 * first, then plan order; `order` = plan order (the order the move arrows change). Finished ones always come last, in
 * plan order. VM-1129: any field of the sort row (`?sort=`, `-` = descending): key, title, status (by the VM-1015
 * order: open before done, so finished ones last only then follow the direction) and task count; finished ones stay
 * last for every field but status.
 */
export type MilestoneListSort = 'progress' | 'order';

export const MILESTONE_SORT_FALLBACK: Sort = { key: 'progress', dir: 'desc' };

export const MILESTONE_SORT_FIELDS = [
  { k: 'progress', label: 'Progress' },
  { k: 'order', label: 'Plan order' },
  { k: 'key', label: 'Key' },
  { k: 'title', label: 'Title' },
  { k: 'status', label: 'Status' },
  { k: 'tasks', label: 'Tasks' },
] as const;

function shareOf(m: MilestoneView): number {
  const { done, total } = progressOf(m);
  return total ? done / total : 0;
}

/** Sort columns over `planned` (the plan order: `order` sorts by the position in it). */
export function milestoneSortColumns(planned: readonly MilestoneView[] = []): SortColumns<MilestoneView> {
  const at = new Map(planned.map((m, i) => [m.id, i]));
  return {
    progress: { value: shareOf, first: 'desc' },
    order: { value: (m) => at.get(m.id) ?? m.order },
    key: { value: (m) => milestoneNumber(m.key) },
    title: { value: (m) => m.title.toLowerCase() },
    status: { value: (m) => statusRank(m.status) },
    tasks: { value: (m) => progressOf(m).total, first: 'desc' },
  };
}

export function listMilestones(ms: readonly MilestoneView[], sort: MilestoneListSort | Sort): MilestoneView[] {
  const s: Sort =
    typeof sort === 'string' ? (sort === 'order' ? { key: 'order', dir: 'asc' } : MILESTONE_SORT_FALLBACK) : sort;
  const planned = sortMilestones(ms);
  // Stable: equal values keep plan order.
  const rows = sortRows(planned, s, milestoneSortColumns(planned));
  if (s.key === 'status') return rows;
  const finished = s.key === 'progress' ? planned : rows;
  return [...rows.filter((m) => !isFinished(m)), ...finished.filter(isFinished)];
}

/** The milestone being worked on: the first one in order that is not done. */
export function currentOf(ms: readonly MilestoneView[]): MilestoneView | undefined {
  return sortMilestones(ms).find((m) => m.status !== 'done');
}

/** Done / counted tasks (cancelled ones don't count) and the percentage. */
export function progressOf(m: Pick<MilestoneView, 'progress'>): { done: number; total: number; pct: number } {
  const total = Math.max(0, m.progress.total - m.progress.cancelled);
  const done = Math.min(m.progress.done, total);
  return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
}

// ── Status breakdown (SegmentedProgress) ───────────────────────────────────────────────────────────────────────

export type SegmentKey = 'done' | 'verified' | 'review' | 'in_progress' | 'blocked' | 'todo';

/** Bar order and colours: done green, verified teal, review yellow, in progress blue, blocked orange, rest grey. */
export const SEGMENTS: readonly { key: SegmentKey; label: string; tone: Tone }[] = [
  { key: 'done', label: 'Done', tone: 'green' },
  { key: 'verified', label: 'Verified', tone: 'teal' },
  { key: 'review', label: 'Review', tone: 'yellow' },
  { key: 'in_progress', label: 'In progress', tone: 'blue' },
  { key: 'blocked', label: 'Blocked', tone: 'ac' },
  { key: 'todo', label: 'To do', tone: 'gray' },
];

export function segmentOf(status: TaskStatus): SegmentKey | null {
  switch (status) {
    case 'done':
    case 'verified':
    case 'review':
    case 'in_progress':
    case 'blocked':
      return status;
    case 'cancelled':
      return null;
    default:
      // backlog, ready, waiting
      return 'todo';
  }
}

export type Breakdown = Record<SegmentKey, number>;

export function emptyBreakdown(): Breakdown {
  return { done: 0, verified: 0, review: 0, in_progress: 0, blocked: 0, todo: 0 };
}

/** Task counts by segment per milestone id (`none` = tasks without a milestone); cancelled tasks are left out. */
export function breakdownByMilestone(tasks: readonly Task[]): Map<string, Breakdown> {
  const out = new Map<string, Breakdown>();
  for (const t of tasks) {
    const seg = segmentOf(t.status);
    if (!seg) continue;
    const id = t.milestone_id ?? 'none';
    const b = out.get(id) ?? emptyBreakdown();
    b[seg] += 1;
    out.set(id, b);
  }
  return out;
}

/**
 * Bar segments in percent of the counted tasks. Without the task list (still loading) the master's counts give a
 * done / to-do split.
 */
export function segmentsFor(
  m: Pick<MilestoneView, 'progress'>,
  b: Breakdown | undefined,
): { key: SegmentKey; count: number; pct: number }[] {
  const counts = b ?? { ...emptyBreakdown(), done: progressOf(m).done, todo: progressOf(m).total - progressOf(m).done };
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  return SEGMENTS.map((s) => ({ key: s.key, count: counts[s.key], pct: total ? (counts[s.key] / total) * 100 : 0 }));
}

/** Tasks of a milestone in status flow order, then priority and key. */
export function tasksOf(tasks: readonly Task[], milestoneId: string): Task[] {
  const flow: TaskStatus[] = [
    'in_progress',
    'review',
    'verified',
    'blocked',
    'waiting',
    'ready',
    'backlog',
    'done',
    'cancelled',
  ];
  const num = (k: string) => Number(k.slice(k.lastIndexOf('-') + 1)) || 0;
  return tasks
    .filter((t) => t.milestone_id === milestoneId)
    .sort(
      (a, b) => flow.indexOf(a.status) - flow.indexOf(b.status) || a.priority - b.priority || num(a.key) - num(b.key),
    );
}

/** The milestone a URL ref names (key, case-insensitive, or id). */
export function findMilestone(ms: readonly MilestoneView[], ref: string | null): MilestoneView | undefined {
  if (!ref) return undefined;
  const up = ref.toUpperCase();
  return ms.find((m) => m.key === up || m.id === ref);
}

// ── Form ↔ bodies ──────────────────────────────────────────────────────────────────────────────────────────────

export interface MilestoneForm {
  /** Create only; empty = the master picks the next `M<n>`. */
  key: string;
  title: string;
  /** One criterion per line. */
  acceptance: string;
}

export const EMPTY_MILESTONE_FORM: MilestoneForm = { key: '', title: '', acceptance: '' };

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

export function milestoneFormOf(m: MilestoneView): MilestoneForm {
  return { key: m.key, title: m.title, acceptance: m.acceptance.join('\n') };
}

/** Client-side checks (the master validates again). `existing` = keys in use, for new milestones. */
export function validateMilestoneForm(f: MilestoneForm, existing: readonly string[] = []): string | null {
  const title = f.title.trim();
  if (!title) return 'The title is required.';
  if (title.length > 200) return 'The title is at most 200 characters.';
  const key = f.key.trim().toUpperCase();
  if (key && !KEY_RE.test(key)) return 'The key is M followed by a number, e.g. M3.';
  if (key && existing.includes(key)) return `${key} already exists.`;
  return null;
}

/** New milestones go to the end: `order` = last order + 1 (the master's default is the key number). */
export function createMilestoneBody(f: MilestoneForm, ms: readonly MilestoneView[]): MilestoneCreate {
  const body: MilestoneCreate = { title: f.title.trim() };
  const key = f.key.trim().toUpperCase();
  if (key) body.key = key;
  const acc = lines(f.acceptance);
  if (acc.length) body.acceptance = acc;
  if (ms.length) body.order = Math.max(...ms.map((m) => m.order)) + 1;
  return body;
}

/** Only changed fields; changed acceptance clears the check on the master. */
export function milestonePatchBody(before: MilestoneForm, after: MilestoneForm): MilestonePatch {
  const p: MilestonePatch = {};
  if (after.title.trim() !== before.title.trim()) p.title = after.title.trim();
  const acc = lines(after.acceptance);
  if (acc.join('\n') !== lines(before.acceptance).join('\n')) p.acceptance = acc;
  return p;
}

// ── Reorder ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * PATCHes that move milestone `id` one place up (-1) or down (+1) in the plan-order list (finished ones last, VM-1016:
 * an open milestone never swaps with a finished one). Neighbours with distinct orders swap them (two writes); ties are
 * resolved by renumbering the list 1…n, writing only the milestones whose order changes.
 */
export function reorderPlan(
  ms: readonly MilestoneView[],
  id: string,
  dir: -1 | 1,
): { milestone: MilestoneView; order: number }[] {
  const list = listMilestones(ms, 'order');
  const i = list.findIndex((m) => m.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return [];
  const a = list[i]!;
  const b = list[j]!;
  if (isFinished(a) !== isFinished(b)) return [];
  if (a.order !== b.order) {
    return [
      { milestone: a, order: b.order },
      { milestone: b, order: a.order },
    ];
  }
  const next = [...list];
  next[i] = b;
  next[j] = a;
  return next.map((m, n) => ({ milestone: m, order: n + 1 })).filter((x) => x.milestone.order !== x.order);
}

// ── Flows ──────────────────────────────────────────────────────────────────────────────────────────────────────

export async function loadMilestones(
  projectId: string,
  client: MilestoneClient = defaultApi,
): Promise<MilestoneView[]> {
  const page = (await client.ops.listMilestones({
    params: { id: projectId },
    query: { limit: 100 } as never,
  })) as { items: MilestoneView[] };
  return page.items;
}

export function createMilestone(
  projectId: string,
  form: MilestoneForm,
  existing: readonly MilestoneView[],
  client: MilestoneClient = defaultApi,
): Promise<MilestoneView> {
  return client.ops.createMilestone({
    params: { id: projectId },
    body: createMilestoneBody(form, existing),
  }) as Promise<MilestoneView>;
}

export async function editMilestone(
  m: MilestoneView,
  before: MilestoneForm,
  after: MilestoneForm,
  client: MilestoneClient = defaultApi,
): Promise<MilestoneView> {
  const patch = milestonePatchBody(before, after);
  if (Object.keys(patch).length === 0) return m;
  return (await client.ops.updateMilestone(
    { params: { id: m.project_id, mid: m.id }, body: patch },
    { ifVersion: m.version },
  )) as MilestoneView;
}

/** Records the acceptance check: passed sets `checked`, failed clears it (the note goes with it). */
export function checkMilestone(
  m: MilestoneView,
  passed: boolean,
  note: string,
  client: MilestoneClient = defaultApi,
): Promise<MilestoneView> {
  const body = note.trim() ? { passed, note: note.trim() } : { passed };
  return client.ops.checkMilestone(
    { params: { id: m.project_id, mid: m.id }, body },
    { ifVersion: m.version },
  ) as Promise<MilestoneView>;
}

export async function deleteMilestone(m: MilestoneView, client: MilestoneClient = defaultApi): Promise<void> {
  await client.ops.deleteMilestone({ params: { id: m.project_id, mid: m.id } }, { ifVersion: m.version });
}

/** Runs a reorder plan in sequence (each write with If-Match); returns the updated milestones. */
export async function moveMilestone(
  ms: readonly MilestoneView[],
  id: string,
  dir: -1 | 1,
  client: MilestoneClient = defaultApi,
): Promise<MilestoneView[]> {
  const out: MilestoneView[] = [];
  for (const { milestone, order } of reorderPlan(ms, id, dir)) {
    out.push(
      (await client.ops.updateMilestone(
        { params: { id: milestone.project_id, mid: milestone.id }, body: { order } },
        { ifVersion: milestone.version },
      )) as MilestoneView,
    );
  }
  return out;
}

/** Replaces (or adds) milestones in a cached list. */
export function upsertMilestones(list: MilestoneView[] | undefined, ms: readonly MilestoneView[]): MilestoneView[] {
  let cur = [...(list ?? [])];
  for (const m of ms) cur = cur.some((x) => x.id === m.id) ? cur.map((x) => (x.id === m.id ? m : x)) : [...cur, m];
  return cur;
}
