/**
 * Milestones model (task 64): order, progress and the status breakdown of a milestone's tasks (DESIGN
 * `MilestoneCard` / `SegmentedProgress`), form ↔ request bodies, reorder plans and the create / edit / check / delete
 * / reorder flows over the typed client (If-Match on every write). The milestone status is derived by the master
 * (SPEC §4.4: done when every non-cancelled task is done and the acceptance is checked), so "complete" here means
 * recording the acceptance check.
 */
import type { BoardTask } from '../board/boardData.js';
import type { MilestoneCreate, MilestonePatch, MilestoneView, Task, TaskStatus } from '@vibem/shared';
import { allPages } from '../../lib/allPages.js';
import { api as defaultApi } from '../../lib/api.js';
import type { Tone } from '../../ui/kit.js';
import { criteriaText, parseCriteria, sameCriteria } from '../../ui/criteria.js';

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

function shareOf(m: MilestoneView): number {
  const { done, total } = progressOf(m);
  return total ? done / total : 0;
}

/** The milestone being worked on: the first one in order that is not done. */
export function currentOf(ms: readonly MilestoneView[]): MilestoneView | undefined {
  return sortMilestones(ms).find((m) => m.status !== 'done');
}

// ── Board › Milestones groups (VM-1443) ────────────────────────────────────────────────────────────────────────

/** How the milestone table sorts inside its groups (`?msort=`): plan order (default), share done, expected finish. */
export type MilestoneTableSort = 'order' | 'progress' | 'due';

export function tableSortOf(raw: string | null): MilestoneTableSort {
  return raw === 'progress' || raw === 'due' ? raw : 'order';
}

/** Tasks still to do (cancelled ones don't count). */
export function remainingOf(m: Pick<MilestoneView, 'progress'>): number {
  const { done, total } = progressOf(m);
  return total - done;
}

/**
 * Open with nothing left: it has tasks, all done, and only the acceptance check is missing (SPEC §4.4). A milestone
 * without tasks still has work left: its tasks are not planned yet.
 */
export function nothingLeft(m: Pick<MilestoneView, 'progress' | 'status'>): boolean {
  return m.status !== 'done' && progressOf(m).total > 0 && remainingOf(m) === 0;
}

export interface MilestoneGroups {
  /** The first open milestone in plan order with work left (else the first open one). */
  current: MilestoneView | undefined;
  /** Open with work left, after the current one. */
  open: MilestoneView[];
  /** Open, nothing left: the acceptance check is missing. */
  check: MilestoneView[];
  done: MilestoneView[];
}

/**
 * The table's groups (VM-1443): Current → Open, work left → Nothing left, check acceptance → Done. Plan order inside
 * each group; `progress` puts the highest share done first, `due` the earliest expected finish (`due(m)` = ms, none
 * last). Both sorts are stable, so ties keep plan order.
 */
export function groupMilestones(
  ms: readonly MilestoneView[],
  sort: MilestoneTableSort = 'order',
  due: (m: MilestoneView) => number | undefined = () => undefined,
): MilestoneGroups {
  const planned = sortMilestones(ms);
  const openOnes = planned.filter((m) => !isFinished(m));
  const current = openOnes.find((m) => !nothingLeft(m)) ?? openOnes[0];
  const by = (list: MilestoneView[]): MilestoneView[] => {
    if (sort === 'progress') return [...list].sort((a, b) => shareOf(b) - shareOf(a));
    if (sort === 'due') {
      const at = (m: MilestoneView) => due(m) ?? Number.MAX_SAFE_INTEGER;
      return [...list].sort((a, b) => at(a) - at(b));
    }
    return list;
  };
  return {
    current,
    open: by(openOnes.filter((m) => m !== current && !nothingLeft(m))),
    check: by(openOnes.filter((m) => m !== current && nothingLeft(m))),
    done: by(planned.filter(isFinished)),
  };
}

/**
 * PATCHes that drop milestone `id` at insertion index `index` among the other milestones of `group` (ids in plan order,
 * the dragged one included): the group's slots in the plan keep their places, the group's milestones are reordered in
 * them and the plan is renumbered 1…n, writing only the milestones whose order changes. Empty when it lands where it was.
 */
export function dropPlan(
  ms: readonly MilestoneView[],
  group: readonly string[],
  id: string,
  index: number,
): { milestone: MilestoneView; order: number }[] {
  const from = group.indexOf(id);
  if (from < 0) return [];
  const rest = group.filter((g) => g !== id);
  const to = Math.max(0, Math.min(index, rest.length));
  if (to === from) return [];
  const moved = [...rest.slice(0, to), id, ...rest.slice(to)];
  const inGroup = new Set(group);
  const planned = sortMilestones(ms);
  const byId = new Map(planned.map((m) => [m.id, m]));
  let k = 0;
  const next = planned.map((m) => (inGroup.has(m.id) ? byId.get(moved[k++]!)! : m));
  return next.map((m, n) => ({ milestone: m, order: n + 1 })).filter((x) => x.milestone.order !== x.order);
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
export function breakdownByMilestone(tasks: readonly BoardTask[]): Map<string, Breakdown> {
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
export function tasksOf(tasks: readonly BoardTask[], milestoneId: string): BoardTask[] {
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
  /** One criterion per line, its further lines indented (`criteriaText`). */
  acceptance: string;
}

export const EMPTY_MILESTONE_FORM: MilestoneForm = { key: '', title: '', acceptance: '' };

export function milestoneFormOf(m: MilestoneView): MilestoneForm {
  return { key: m.key, title: m.title, acceptance: criteriaText(m.acceptance) };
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
  const acc = parseCriteria(f.acceptance);
  if (acc.length) body.acceptance = acc;
  if (ms.length) body.order = Math.max(...ms.map((m) => m.order)) + 1;
  return body;
}

/** Only changed fields; changed acceptance clears the check on the master. */
export function milestonePatchBody(before: MilestoneForm, after: MilestoneForm): MilestonePatch {
  const p: MilestonePatch = {};
  if (after.title.trim() !== before.title.trim()) p.title = after.title.trim();
  const acc = parseCriteria(after.acceptance);
  if (!sameCriteria(acc, parseCriteria(before.acceptance))) p.acceptance = acc;
  return p;
}

// ── Flows ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Every milestone of the project, finished ones too: a list cut at one page hides the newest (VM-2707). */
export function loadMilestones(projectId: string, client: MilestoneClient = defaultApi): Promise<MilestoneView[]> {
  return allPages<MilestoneView>((query) => client.ops.listMilestones({ params: { id: projectId }, query }));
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

/** Runs a drop plan ({@link dropPlan}) in sequence (each write with If-Match); returns the updated milestones. */
export async function dropMilestone(
  ms: readonly MilestoneView[],
  group: readonly string[],
  id: string,
  index: number,
  client: MilestoneClient = defaultApi,
): Promise<MilestoneView[]> {
  const out: MilestoneView[] = [];
  for (const { milestone, order } of dropPlan(ms, group, id, index)) {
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
