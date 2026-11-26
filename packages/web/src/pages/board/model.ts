/**
 * Task board model (task 63): columns, the owner's status moves (SPEC §4.3 / API.md "Status actions" — the same
 * source statuses the master accepts, so a drop the board allows is a move the master accepts), card flags, filters,
 * form ↔ request bodies and the create / edit / move flows over the typed client (If-Match on every write).
 */
import type { Task, TaskAction, TaskCreate, TaskPatch, TaskStatus, TaskType } from '@vibem/shared';
import { api as defaultApi } from '../../lib/api.js';

export type BoardClient = Pick<typeof defaultApi, 'ops'>;

export const STATUS_ORDER: readonly TaskStatus[] = [
  'backlog',
  'ready',
  'in_progress',
  'review',
  'verified',
  'done',
  'blocked',
  'waiting',
  'cancelled',
];

/** Kanban columns (DESIGN §5 Board): the main flow, then blocked and waiting; cancelled only on request. */
export function boardColumns(showCancelled: boolean): TaskStatus[] {
  return STATUS_ORDER.filter((s) => showCancelled || s !== 'cancelled');
}

export const STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: 'Backlog',
  ready: 'Ready',
  in_progress: 'In progress',
  review: 'Review',
  verified: 'Verified',
  done: 'Done',
  blocked: 'Blocked',
  waiting: 'Waiting',
  cancelled: 'Cancelled',
};

/** Source statuses each action accepts for the owner (master `tasks/service.ts`: FROM, OWNER_DONE_FROM). */
export const ACTION_FROM: Record<TaskAction, readonly TaskStatus[]> = {
  start: ['ready'],
  review: ['in_progress'],
  verify: ['review'],
  done: ['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting'],
  reject: ['review', 'verified'],
  block: ['backlog', 'ready', 'in_progress', 'review', 'verified', 'waiting'],
  reopen: ['backlog', 'in_progress', 'review', 'verified', 'done', 'blocked', 'waiting', 'cancelled'],
  cancel: ['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting'],
};

export const ACTION_LABEL: Record<TaskAction, string> = {
  start: 'Start',
  review: 'To review',
  verify: 'Verify',
  done: 'Mark done',
  reject: 'Reject',
  block: 'Block',
  reopen: 'Reopen',
  cancel: 'Cancel task',
};

/** Actions whose note matters: block (the inbox item's context) and reject (becomes the handoff). */
export const NOTE_ACTIONS: ReadonlySet<TaskAction> = new Set(['block', 'reject']);

/**
 * Actions the owner can take on the task now, in button order. `verify` only for owner-review tasks (without owner
 * review it equals Mark done).
 */
export function legalActions(task: Pick<Task, 'status' | 'owner_review'>): TaskAction[] {
  const order: TaskAction[] = ['start', 'review', 'verify', 'done', 'reject', 'reopen', 'block', 'cancel'];
  return order.filter((a) => ACTION_FROM[a].includes(task.status) && (a !== 'verify' || task.owner_review));
}

export type Move = { ok: true; action: TaskAction; note: boolean } | { ok: false; reason: string };

/** What dropping `task` on column `to` does: the one action that gets it there, or why it cannot go there. */
export function moveFor(task: Pick<Task, 'status' | 'owner_review'>, to: TaskStatus): Move {
  const from = task.status;
  if (from === to) return { ok: false, reason: `Already ${STATUS_LABEL[to].toLowerCase()}.` };
  const via = (action: TaskAction): Move =>
    ACTION_FROM[action].includes(from)
      ? { ok: true, action, note: NOTE_ACTIONS.has(action) }
      : {
          ok: false,
          reason: `A ${STATUS_LABEL[from].toLowerCase()} task cannot go to ${STATUS_LABEL[to].toLowerCase()}.`,
        };
  switch (to) {
    case 'ready':
      return via('reopen');
    case 'in_progress':
      return via('start');
    case 'review':
      return via('review');
    case 'verified':
      if (from === 'review' && !task.owner_review) {
        return { ok: false, reason: 'Only tasks with owner review stop at verified; drop it on done.' };
      }
      return via('verify');
    case 'done':
      return via('done');
    case 'blocked':
      return via('block');
    case 'cancelled':
      return via('cancel');
    case 'backlog':
      return { ok: false, reason: 'Tasks do not move back to the backlog; reopen makes them ready.' };
    case 'waiting':
      return { ok: false, reason: 'Tasks wait on a cross-project request, not by hand.' };
  }
}

/** Number of a task key (`SM-12` → 12) for stable ordering. */
export function keyNumber(key: string): number {
  const n = Number(key.slice(key.lastIndexOf('-') + 1));
  return Number.isFinite(n) ? n : 0;
}

/** Within a column: priority first (0 = urgent), then key order. */
export function byPriority(a: Task, b: Task): number {
  return a.priority - b.priority || keyNumber(a.key) - keyNumber(b.key);
}

/** List view order: status flow, then priority and key. */
export function byStatus(a: Task, b: Task): number {
  return STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || byPriority(a, b);
}

export function groupByStatus(tasks: Task[]): Map<TaskStatus, Task[]> {
  const out = new Map<TaskStatus, Task[]>(STATUS_ORDER.map((s) => [s, []]));
  for (const t of tasks) out.get(t.status)?.push(t);
  for (const list of out.values()) list.sort(byPriority);
  return out;
}

export type FlagTone = 'ac' | 'tx2' | 'red' | 'yellow';
export interface Flag {
  label: string;
  tone: FlagTone;
}

/** Card flags (DESIGN TaskCard): blocked, waiting, rejected (attempts > 0 while open), owner review. */
export function taskFlags(t: Task): Flag[] {
  const flags: Flag[] = [];
  if (t.status === 'blocked') flags.push({ label: 'blocked', tone: 'ac' });
  if (t.status === 'waiting') flags.push({ label: 'waiting', tone: 'tx2' });
  if (t.attempts > 0 && t.status !== 'done' && t.status !== 'cancelled') {
    flags.push({ label: t.attempts >= t.max_attempts ? 'rejected (max)' : `rejected ×${t.attempts}`, tone: 'red' });
  }
  if (t.owner_review && t.status !== 'done' && t.status !== 'cancelled') {
    flags.push({ label: 'owner review', tone: 'yellow' });
  }
  return flags;
}

/** Priority pill tone: P0 red, P1 orange, P2 tx2, P3 tx3. */
export function priorityTone(p: number): 'red' | 'ac' | 'tx2' | 'tx3' {
  return p <= 0 ? 'red' : p === 1 ? 'ac' : p === 2 ? 'tx2' : 'tx3';
}

/** Source tag text: `project:<id>` → `project:<slug or short id>`. */
export function sourceLabel(source: string, projectName?: (id: string) => string | undefined): string {
  if (source.startsWith('project:')) {
    const id = source.slice(8);
    return `project:${projectName?.(id) ?? id.slice(0, 8)}`;
  }
  return source;
}

/** The kind of a source for the source filter (`project:<id>` → `project`, `external:<k>` → `external`). */
export function sourceKind(source: string): string {
  const i = source.indexOf(':');
  return i < 0 ? source : source.slice(0, i);
}

export const SOURCE_KINDS = ['owner', 'controller', 'agent', 'test', 'project', 'external'] as const;
export const TASK_MODES = ['dev', 'test', 'any'] as const;
export const TASK_TYPES: readonly TaskType[] = ['feature', 'bug', 'chore', 'research', 'test', 'merge', 'request'];

export interface BoardFilter {
  /** Milestone id, `none` (no milestone) or null (all). */
  milestone: string | null;
  source: string | null;
  label: string | null;
  mode: string | null;
  q: string;
  showCancelled: boolean;
}

export const NO_FILTER: BoardFilter = {
  milestone: null,
  source: null,
  label: null,
  mode: null,
  q: '',
  showCancelled: false,
};

/** Board filter from the URL (`?milestone=&source=&label=&mode=&q=&cancelled=1`). */
export function parseFilter(params: URLSearchParams): BoardFilter {
  const get = (k: string) => params.get(k) || null;
  const source = get('source');
  const mode = get('mode');
  return {
    milestone: get('milestone'),
    source: source && (SOURCE_KINDS as readonly string[]).includes(source) ? source : null,
    label: get('label'),
    mode: mode && (TASK_MODES as readonly string[]).includes(mode) ? mode : null,
    q: params.get('q') ?? '',
    showCancelled: params.get('cancelled') === '1',
  };
}

export function matchesFilter(t: Task, f: BoardFilter): boolean {
  if (!f.showCancelled && t.status === 'cancelled') return false;
  if (f.milestone === 'none' ? t.milestone_id !== null : f.milestone && t.milestone_id !== f.milestone) return false;
  if (f.source && sourceKind(t.source) !== f.source) return false;
  if (f.label && !t.labels.includes(f.label)) return false;
  if (f.mode && t.mode !== f.mode) return false;
  const q = f.q.trim().toLowerCase();
  if (q && !`${t.key} ${t.title} ${t.description}`.toLowerCase().includes(q)) return false;
  return true;
}

export function isFiltered(f: BoardFilter): boolean {
  return Boolean(f.milestone || f.source || f.label || f.mode || f.q.trim());
}

/** URL keys of the filters `isFiltered` reports ("Clear filters" removes them; view, task and cancelled stay). */
export const FILTER_KEYS = ['milestone', 'source', 'label', 'mode', 'q'] as const;

/** The board's search params without any filter (task 336: one update, not one per key from stale params). */
export function clearedFilters(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const k of FILTER_KEYS) next.delete(k);
  return next;
}

/** Every label used in the project, sorted. */
export function allLabels(tasks: Task[]): string[] {
  return [...new Set(tasks.flatMap((t) => t.labels))].sort((a, b) => a.localeCompare(b));
}

// ── Form ↔ bodies ──────────────────────────────────────────────────────────────────────────────────────────────

/** The create / edit form's state: plain strings, as the inputs hold them. */
export interface TaskForm {
  title: string;
  description: string;
  /** One criterion per line. */
  acceptance: string;
  type: TaskType;
  priority: number;
  milestone_id: string;
  /** Comma-separated. */
  labels: string;
  mode: 'dev' | 'test' | 'any';
  owner_review: boolean;
  /** Comma- or space-separated task keys. */
  depends_on: string;
  /** Task key or empty. */
  parent: string;
  max_attempts: number;
  /** Create only. */
  status: 'ready' | 'backlog';
}

export const EMPTY_FORM: TaskForm = {
  title: '',
  description: '',
  acceptance: '',
  type: 'feature',
  priority: 2,
  milestone_id: '',
  labels: '',
  mode: 'any',
  owner_review: false,
  depends_on: '',
  parent: '',
  max_attempts: 3,
  status: 'ready',
};

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const list = (s: string) =>
  s
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
const labelList = (s: string) => [
  ...new Set(
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  ),
];

/** Form state of an existing task; `keyOf` turns dependency / parent ids into keys (falls back to the id). */
export function formOf(t: Task, keyOf: (id: string) => string | undefined = () => undefined): TaskForm {
  return {
    title: t.title,
    description: t.description,
    acceptance: t.acceptance.join('\n'),
    type: t.type,
    priority: t.priority,
    milestone_id: t.milestone_id ?? '',
    labels: t.labels.join(', '),
    mode: t.mode,
    owner_review: t.owner_review,
    depends_on: t.depends_on.map((id) => keyOf(id) ?? id).join(', '),
    parent: t.parent_id ? (keyOf(t.parent_id) ?? t.parent_id) : '',
    max_attempts: t.max_attempts,
    status: t.status === 'backlog' ? 'backlog' : 'ready',
  };
}

/** Client-side checks before a request (the master validates again). Returns an error message or null. */
export function validateForm(f: TaskForm): string | null {
  const title = f.title.trim();
  if (!title) return 'The title is required.';
  if (title.length > 200) return 'The title is at most 200 characters.';
  if (labelList(f.labels).some((l) => l.length > 50)) return 'Labels are at most 50 characters each.';
  if (!Number.isInteger(f.max_attempts) || f.max_attempts < 1) return 'Max attempts must be 1 or more.';
  return null;
}

export function createBody(f: TaskForm): TaskCreate {
  const body: TaskCreate = {
    title: f.title.trim(),
    type: f.type,
    priority: f.priority,
    mode: f.mode,
    status: f.status,
    source: 'owner',
    owner_review: f.owner_review,
  };
  if (f.description.trim()) body.description = f.description;
  const acc = lines(f.acceptance);
  if (acc.length) body.acceptance = acc;
  if (f.milestone_id) body.milestone_id = f.milestone_id;
  const labels = labelList(f.labels);
  if (labels.length) body.labels = labels;
  const deps = list(f.depends_on);
  if (deps.length) body.depends_on = deps;
  if (f.parent.trim()) body.parent_id = f.parent.trim();
  if (f.max_attempts !== EMPTY_FORM.max_attempts) body.max_attempts = f.max_attempts;
  return body;
}

/** Only the fields the form changed (PATCH semantics); empty object = nothing to save. */
export function patchBody(before: TaskForm, after: TaskForm): TaskPatch {
  const p: TaskPatch = {};
  if (after.title.trim() !== before.title.trim()) p.title = after.title.trim();
  if (after.description !== before.description) p.description = after.description;
  const acc = lines(after.acceptance);
  if (acc.join('\n') !== lines(before.acceptance).join('\n')) p.acceptance = acc;
  if (after.type !== before.type) p.type = after.type;
  if (after.priority !== before.priority) p.priority = after.priority;
  if (after.milestone_id !== before.milestone_id) p.milestone_id = after.milestone_id || null;
  const labels = labelList(after.labels);
  if (labels.join('\n') !== labelList(before.labels).join('\n')) p.labels = labels;
  if (after.mode !== before.mode) p.mode = after.mode;
  if (after.owner_review !== before.owner_review) p.owner_review = after.owner_review;
  const deps = list(after.depends_on).map((d) => d.toUpperCase());
  if (
    deps.join(',') !==
    list(before.depends_on)
      .map((d) => d.toUpperCase())
      .join(',')
  )
    p.depends_on = deps;
  if (after.parent.trim().toUpperCase() !== before.parent.trim().toUpperCase())
    p.parent_id = after.parent.trim() || null;
  if (after.max_attempts !== before.max_attempts) p.max_attempts = after.max_attempts;
  return p;
}

// ── Flows (what the screen calls; tests drive them against a fake master) ───────────────────────────────────────

export const boardKey = (projectId: string) => ['tasks', 'board', projectId] as const;
export const taskKey = (id: string) => ['tasks', 'one', id] as const;

/** Every task of the project (pages of 500, up to 5000). */
export async function loadBoard(projectId: string, client: BoardClient = defaultApi): Promise<Task[]> {
  const out: Task[] = [];
  let cursor: string | undefined;
  do {
    const page = (await client.ops.listTasks({
      params: { id: projectId },
      query: { limit: 500, ...(cursor ? { cursor } : {}) } as never,
    })) as { items: Task[]; next_cursor: string | null };
    out.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor && out.length < 5000);
  return out;
}

export function createTask(projectId: string, form: TaskForm, client: BoardClient = defaultApi): Promise<Task> {
  return client.ops.createTask({ params: { id: projectId }, body: createBody(form) }) as Promise<Task>;
}

/** Saves the changed fields with If-Match on the version the form was opened at (409 `version_conflict` if stale). */
export async function editTask(
  task: Task,
  before: TaskForm,
  after: TaskForm,
  client: BoardClient = defaultApi,
): Promise<Task> {
  const patch = patchBody(before, after);
  if (Object.keys(patch).length === 0) return task;
  return (await client.ops.updateTask({ params: { id: task.id }, body: patch }, { ifVersion: task.version })) as Task;
}

const ACTION_OP = {
  start: 'startTask',
  review: 'reviewTask',
  verify: 'verifyTask',
  done: 'completeTask',
  reject: 'rejectTask',
  block: 'blockTask',
  reopen: 'reopenTask',
  cancel: 'cancelTask',
} as const satisfies Record<TaskAction, string>;

/** Runs a status action with If-Match. */
export async function actOnTask(
  task: Task,
  action: TaskAction,
  note?: string,
  client: BoardClient = defaultApi,
): Promise<Task> {
  const body = note?.trim() ? { note: note.trim() } : {};
  return (await client.ops[ACTION_OP[action]]({ params: { id: task.id }, body }, { ifVersion: task.version })) as Task;
}

/** Moves a task to a column: the one legal action, or throws with the reason (never sends an illegal move). */
export function moveTask(task: Task, to: TaskStatus, note?: string, client: BoardClient = defaultApi): Promise<Task> {
  const m = moveFor(task, to);
  if (!m.ok) return Promise.reject(new Error(m.reason));
  return actOnTask(task, m.action, note, client);
}

/** Replaces (or adds) a task in a cached list. */
export function upsert(list: Task[] | undefined, t: Task): Task[] {
  const cur = list ?? [];
  return cur.some((x) => x.id === t.id) ? cur.map((x) => (x.id === t.id ? t : x)) : [...cur, t];
}
