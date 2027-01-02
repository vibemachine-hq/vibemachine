/**
 * Task board model (task 63): columns, the owner's status moves (SPEC §4.3 / API.md "Status actions" — the same
 * source statuses the master accepts, so a drop the board allows is a move the master accepts), card flags, filters,
 * form ↔ request bodies and the create / edit / move flows over the typed client (If-Match on every write).
 */
import type { QueryClient } from '@tanstack/react-query';
import type {
  CrossProjectRequestResult,
  FollowupCreate,
  FollowupCreated,
  FollowupView,
  GpuRequest,
  InboxItem,
  LaneView,
  Task,
  TaskAction,
  TaskCreate,
  TaskPatch,
  TaskRequirements,
  TaskRoute,
  TaskSize,
  TaskStatus,
  TaskType,
  TestDeviceRequirement,
  UiMode,
} from '@vibem/shared';
import {
  formatDeviceRequirement,
  hasRequirements,
  MAX_TEST_DEVICE_REQUIREMENTS,
  parseDeviceRequirements,
} from '@vibem/shared';
import { api as defaultApi } from '../../lib/api.js';
import {
  EMPTY_PROFILE,
  profileBody,
  profileFormOf,
  sameProfile,
  type RunProfileForm,
} from '../../ui/runProfileModel.js';
import { plainTerm } from '../../ui/simple.js';
import { criteriaText, parseCriteria, sameCriteria } from '../../ui/criteria.js';
import { boardKey, closedAt, type BoardTask } from './boardData.js';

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
  unready: ['ready'],
  cancel: ['backlog', 'ready', 'in_progress', 'review', 'verified', 'blocked', 'waiting'],
  // A run gives back its task (VM-885); the board offers reopen for the same move instead.
  release: ['in_progress'],
};

export const ACTION_LABEL: Record<TaskAction, string> = {
  start: 'Start',
  review: 'To review',
  verify: 'Verify',
  done: 'Mark done',
  reject: 'Reject',
  block: 'Block',
  reopen: 'Reopen',
  unready: 'Back to backlog',
  cancel: 'Cancel task',
  release: 'Release',
};

/** Whether an action opens a dialog first: a note, what a cancelled task duplicates, the browser check (VM-2826). */
export function asksFirst(a: TaskAction, mode: UiMode): boolean {
  return NOTE_ACTIONS.has(a) || a === 'cancel' || (a === 'verify' && mode === 'expert');
}

/** Actions whose note matters: block (the inbox item's context) and reject (becomes the handoff). */
export const NOTE_ACTIONS: ReadonlySet<TaskAction> = new Set(['block', 'reject']);

/**
 * Actions the owner can take on the task now, in button order. `verify` only for owner-review tasks (without owner
 * review it equals Mark done).
 */
export function legalActions(task: Pick<Task, 'status' | 'owner_review'>): TaskAction[] {
  const order: TaskAction[] = ['start', 'review', 'verify', 'done', 'reject', 'reopen', 'unready', 'block', 'cancel'];
  return order.filter((a) => ACTION_FROM[a].includes(task.status) && (a !== 'verify' || task.owner_review));
}

/** The phone drawer's action bar picks from these first (VM-1629, design VM-1598 §3), the rest go to its ⋯ sheet. */
const BAR_FIRST: readonly TaskAction[] = ['start', 'review', 'verify', 'done', 'reject', 'reopen'];

/**
 * Phones (VM-1630): the task drawer's sticky action bar — the run button when there is one to offer (start / refused /
 * held), then the status's primary actions (two without a run button, one with it); every other legal action goes to
 * the ⋯ sheet, Cancel last.
 */
export function barActions(
  task: Pick<Task, 'status' | 'owner_review'>,
  run: 'start' | 'refused' | 'held' | null,
  mode: UiMode = 'expert',
): { run: 'start' | 'refused' | 'held' | null; actions: TaskAction[]; rest: TaskAction[] } {
  const legal = legalActions(task);
  // Simple mode (VM-2199): one status button, Mark done when the owner may mark it done (else the first of the bar's).
  const first = mode === 'simple' ? (legal.includes('done') ? ['done' as const] : BAR_FIRST) : BAR_FIRST;
  const actions = first.filter((a) => legal.includes(a)).slice(0, mode === 'simple' || run ? 1 : 2);
  return { run, actions, rest: legal.filter((a) => !actions.includes(a)) };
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
      return from === 'ready'
        ? via('unready')
        : { ok: false, reason: 'Only ready tasks go back to the backlog; reopen makes the others ready.' };
    case 'waiting':
      return { ok: false, reason: 'Tasks wait on a cross-project request, not by hand.' };
  }
}

// ── Columns (task 535, DESIGN §5 Board) ────────────────────────────────────────────────────────────────────────

/** `simple` (default): To do · In progress · Review · Done; `classic`: one column per status (power users). */
export type ColumnSet = 'simple' | 'classic';
export type Density = 'comfortable' | 'compact';

/**
 * A drop zone: a column's main area, or the backlog part of To do (below the "Not ready yet" divider). A card shows in
 * the zone whose `statuses` hold its status; a card dropped on a zone moves to `target`.
 */
export interface Zone {
  id: string;
  label: string;
  statuses: readonly TaskStatus[];
  target: TaskStatus;
}

export interface BoardColumn extends Zone {
  /** To do only: the backlog zone below the divider. */
  backlog?: Zone;
  /** In progress (default set, task VM-339): tasks waiting for the owner go below a "Waiting for you" divider. */
  ownerWaits?: boolean;
}

export const BACKLOG_ZONE: Zone = {
  id: 'todo:backlog',
  label: 'Not ready yet (backlog)',
  statuses: ['backlog'],
  target: 'backlog',
};

/**
 * Default columns: blocked / waiting cards stay in In progress (badges; the "Blocked / waiting" chip narrows to them),
 * those waiting for the owner below a divider (task VM-339); verified cards stay in Review (badge).
 */
const SIMPLE_COLUMNS: readonly BoardColumn[] = [
  { id: 'todo', label: 'To do', statuses: ['ready'], target: 'ready', backlog: BACKLOG_ZONE },
  {
    id: 'in_progress',
    label: 'In progress',
    statuses: ['in_progress', 'blocked', 'waiting'],
    target: 'in_progress',
    ownerWaits: true,
  },
  { id: 'review', label: 'Review', statuses: ['review', 'verified'], target: 'review' },
  { id: 'done', label: 'Done', statuses: ['done'], target: 'done' },
];

/** Kanban columns of a set; cancelled only on request (filter chip). */
export function boardColumns(set: ColumnSet, showCancelled: boolean): BoardColumn[] {
  if (set === 'classic') {
    return STATUS_ORDER.filter((s) => showCancelled || s !== 'cancelled').map((s) => ({
      id: s,
      label: STATUS_LABEL[s],
      statuses: [s],
      target: s,
    }));
  }
  const cancelled: BoardColumn = { id: 'cancelled', label: 'Cancelled', statuses: ['cancelled'], target: 'cancelled' };
  return showCancelled ? [...SIMPLE_COLUMNS, cancelled] : [...SIMPLE_COLUMNS];
}

/** Every drop zone in reading order (To do, its backlog, then the other columns). */
export function zonesOf(columns: readonly BoardColumn[]): Zone[] {
  return columns.flatMap((c) => (c.backlog ? [c, c.backlog] : [c]));
}

/** The column a status shows in. */
export function columnOfStatus(columns: readonly BoardColumn[], status: TaskStatus): BoardColumn | undefined {
  return columns.find((c) => c.statuses.includes(status) || c.backlog?.statuses.includes(status));
}

/** Done shows the latest N (by done time) until "Show all". */
export const DONE_LIMIT = 10;

/** The Kanban's Done shows the tasks done in the last N days until "Show all" (VM-1441). */
export const DONE_DAYS = 7;

/** The start of the Done window: `days` before `now`, as an ISO time. */
export const doneSince = (now: number, days = DONE_DAYS) => new Date(now - days * 86_400_000).toISOString();

export interface ColumnView {
  column: BoardColumn;
  /** Cards of the main zone, in order. */
  tasks: BoardTask[];
  /** To do: backlog cards below the divider. */
  backlog: BoardTask[];
  /** In progress: cards waiting for the owner, below the "Waiting for you" divider (task VM-339). */
  waiting: BoardTask[];
  /** Every card of the column (both zones, including the ones Done hides). */
  count: number;
  /** Done cards beyond the limit. */
  hidden: number;
}

/**
 * Cards per column: priority then key; Done newest first, cut to `doneLimit` (or to the ones done at or after `since`,
 * VM-1441) unless `showAllDone`. `ownerWait` tells
 * which cards wait for the owner (task VM-339): a column with `ownerWaits` lists them apart, after its other cards. `older`:
 * closed tasks not loaded yet (VM-3078), counted as hidden ones.
 */
export function columnViews(
  tasks: readonly BoardTask[],
  columns: readonly BoardColumn[],
  {
    doneLimit = DONE_LIMIT,
    showAllDone = false,
    since,
    ownerWait,
    older,
  }: {
    doneLimit?: number;
    showAllDone?: boolean;
    since?: string;
    ownerWait?: (t: BoardTask) => boolean;
    older?: { done: number; cancelled: number };
  } = {},
): ColumnView[] {
  return columns.map((column) => {
    const mine = tasks.filter((t) => column.statuses.includes(t.status));
    const apart = column.ownerWaits && ownerWait ? ownerWait : () => false;
    const main = mine.filter((t) => !apart(t));
    const waiting = mine.filter(apart).sort(byPriority);
    const zone = column.backlog;
    const backlog = zone ? tasks.filter((t) => zone.statuses.includes(t.status)).sort(byPriority) : [];
    if (column.target === 'done') {
      main.sort((a, b) => closedAt(b).localeCompare(closedAt(a)) || keyNumber(b.key) - keyNumber(a.key));
      const shown = showAllDone
        ? main
        : since !== undefined
          ? main.filter((t) => closedAt(t) >= since)
          : main.slice(0, doneLimit);
      const count = main.length + (older?.done ?? 0);
      return { column, tasks: shown, backlog, waiting, count, hidden: count - shown.length };
    }
    main.sort(byPriority);
    return { column, tasks: main, backlog, waiting, count: main.length + backlog.length + waiting.length, hidden: 0 };
  });
}

/** What dropping `task` on `zone` does: null when it is already there (no request), else the move or the refusal. */
export function dropFor(task: Pick<Task, 'status' | 'owner_review'>, zone: Pick<Zone, 'statuses' | 'target'>) {
  if (zone.statuses.includes(task.status)) return null;
  return moveFor(task, zone.target);
}

/**
 * Keyboard moves (Alt+Arrow on a focused card): left / right go to the previous / next column, up / down between the
 * zones of a column (To do ↔ its backlog). Null at the edges.
 */
export function neighbourZone(
  columns: readonly BoardColumn[],
  status: TaskStatus,
  dir: 'left' | 'right' | 'up' | 'down',
): Zone | null {
  const col = columnOfStatus(columns, status);
  if (!col) return null;
  if (dir === 'up' || dir === 'down') {
    if (!col.backlog) return null;
    const inBacklog = col.backlog.statuses.includes(status);
    if (dir === 'up') return inBacklog ? col : null;
    return inBacklog ? null : col.backlog;
  }
  return columns[columns.indexOf(col) + (dir === 'left' ? -1 : 1)] ?? null;
}

/** "Move to…" menu targets: every status the task can legally move to now, in flow order. */
export function moveTargets(task: Pick<Task, 'status' | 'owner_review'>): TaskStatus[] {
  return STATUS_ORDER.filter((s) => moveFor(task, s).ok);
}

/** Phone: the column shown — the chosen one if it exists, else the first with cards, else the first. */
export function phoneColumn(views: readonly ColumnView[], chosen: string | null): string | undefined {
  if (chosen && views.some((v) => v.column.id === chosen)) return chosen;
  return (views.find((v) => v.count > 0) ?? views[0])?.column.id;
}

/** Board view settings remembered per browser (localStorage `vm-board`). */
export interface BoardPrefs {
  columns: ColumnSet;
  density: Density;
  /** Ids of collapsed columns (desktop; phones show one column at a time). */
  collapsed: string[];
}

export const PREFS_KEY = 'vm-board';
export const DEFAULT_PREFS: BoardPrefs = { columns: 'simple', density: 'comfortable', collapsed: [] };

/** Stored prefs; anything unreadable falls back to the defaults field by field. */
export function parsePrefs(raw: string | null | undefined): BoardPrefs {
  let v: Partial<Record<keyof BoardPrefs, unknown>> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object') v = parsed as typeof v;
  } catch {
    // Corrupt value: defaults.
  }
  return {
    columns: v.columns === 'classic' ? 'classic' : 'simple',
    density: v.density === 'compact' ? 'compact' : 'comfortable',
    collapsed: Array.isArray(v.collapsed) ? v.collapsed.filter((x): x is string => typeof x === 'string') : [],
  };
}

/** The collapsed columns with `id` added, or removed when it is there. */
export function toggleCollapsed(collapsed: readonly string[], id: string): string[] {
  return collapsed.includes(id) ? collapsed.filter((c) => c !== id) : [...collapsed, id];
}

/** Number of a task key (`SM-12` → 12) for stable ordering. */
export function keyNumber(key: string): number {
  const n = Number(key.slice(key.lastIndexOf('-') + 1));
  return Number.isFinite(n) ? n : 0;
}

/** Within a column: priority first (0 = urgent), then key order. */
export function byPriority(a: BoardTask, b: BoardTask): number {
  return a.priority - b.priority || keyNumber(a.key) - keyNumber(b.key);
}

/**
 * Where a dropped card will show in a zone (task 544): columns keep their sort (priority then key; Done newest first),
 * so the insertion slot goes to that position rather than under the pointer.
 */
export function landingIndex(task: BoardTask, zoneTasks: readonly BoardTask[], target: TaskStatus): number {
  if (target === 'done') return 0;
  return zoneTasks.filter((t) => t.id !== task.id && byPriority(t, task) < 0).length;
}

/** List view order: status flow, then priority and key. */
export function byStatus(a: BoardTask, b: BoardTask): number {
  return STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || byPriority(a, b);
}

export function groupByStatus(tasks: BoardTask[]): Map<TaskStatus, BoardTask[]> {
  const out = new Map<TaskStatus, BoardTask[]>(STATUS_ORDER.map((s) => [s, []]));
  for (const t of tasks) out.get(t.status)?.push(t);
  for (const list of out.values()) list.sort(byPriority);
  return out;
}

export type FlagTone = 'ac' | 'tx2' | 'red' | 'yellow' | 'green';
export interface Flag {
  label: string;
  tone: FlagTone;
}

/** `merged 1a2b3c4` (the newest repo merge; `+N` more repos, VM-1647); null before the merge, normal in Review (VM-2751). */
export function mergedFlag(t: Pick<BoardTask, 'merged'>): Flag | null {
  const merges = Object.values(t.merged ?? {}).sort((a, b) => (a.at < b.at ? 1 : -1));
  if (!merges.length) return null;
  const more = merges.length > 1 ? ` +${merges.length - 1}` : '';
  return { label: `merged ${merges[0]!.sha.slice(0, 7)}${more}`, tone: 'green' };
}

/**
 * Card flags (DESIGN TaskCard): blocked, waiting, verified, rejected (attempts > 0 while open), owner review, merged on
 * review cards.
 */
export function taskFlags(t: BoardTask): Flag[] {
  const flags: Flag[] = [];
  if (t.status === 'blocked') flags.push({ label: 'blocked', tone: 'ac' });
  if (t.status === 'waiting') flags.push({ label: 'waiting', tone: 'tx2' });
  if (t.status === 'verified') flags.push({ label: 'verified', tone: 'green' });
  if (t.attempts > 0 && t.status !== 'done' && t.status !== 'cancelled') {
    flags.push({ label: t.attempts >= t.max_attempts ? 'rejected (max)' : `rejected ×${t.attempts}`, tone: 'red' });
  }
  if (t.owner_review && t.status !== 'done' && t.status !== 'cancelled') {
    flags.push({ label: 'owner review', tone: 'yellow' });
  }
  // Workflow v2 per-task merge (VM-1647): a review card says when its work is on the merge branch.
  const merged = t.status === 'review' ? mergedFlag(t) : null;
  if (merged) flags.push(merged);
  // Untrusted external content (VM-844): until approved it never becomes work for a run.
  if (t.untrusted) flags.push({ label: 'untrusted', tone: t.trust_approved_by ? 'yellow' : 'red' });
  return flags;
}

// ── Waiting for the owner (task VM-339) ──────────────────────────────────────────────────────────────────────

/** What a task waiting for the owner shows: its open inbox item, what to do, since when. */
export interface OwnerWait {
  item_id: string;
  /** "Owner check: <first step>" — the item's kind and what the owner has to do. */
  note: string;
  /** The item's creation time (the wait's start). */
  since: string;
}

const WAIT_KIND: Partial<Record<InboxItem['type'], string>> = { owner_task: 'Owner check' };

/** The first line of the item's steps (headings and list markers dropped), else its title. */
function firstStep(item: Pick<InboxItem, 'title' | 'context'>): string {
  for (const raw of item.context.split('\n')) {
    const line = raw
      .trim()
      .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .trim();
    if (line && !line.startsWith('#')) return line;
  }
  return item.title.replace(/^Owner check needed:\s*/, '');
}

/** One-line note of an owner wait: kind and the first step. */
export function ownerWaitNote(item: Pick<InboxItem, 'type' | 'title' | 'context'>): string {
  const kind = WAIT_KIND[item.type] ?? item.type.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return `${kind}: ${firstStep(item)}`;
}

/**
 * Tasks that wait for the owner: `waiting` on an open inbox item (`vibem task wait-owner` sets `waiting_on` to its
 * `owner_task` item). A task waiting on a cross-project request (`waiting_on` = a task) is not one.
 */
export function ownerWaits(
  tasks: readonly Pick<Task, 'id' | 'status' | 'waiting_on'>[],
  items: readonly Pick<InboxItem, 'id' | 'type' | 'title' | 'context' | 'status' | 'created_at'>[],
): Map<string, OwnerWait> {
  const open = new Map(items.filter((i) => i.status === 'open').map((i) => [i.id, i]));
  const out = new Map<string, OwnerWait>();
  for (const t of tasks) {
    const item = t.status === 'waiting' && t.waiting_on ? open.get(t.waiting_on) : undefined;
    if (item) out.set(t.id, { item_id: item.id, note: ownerWaitNote(item), since: item.created_at });
  }
  return out;
}

/** "waiting 14 h", "waiting 3 d", "waiting 5 min", "waiting since just now". */
export function waitingAge(since: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  if (s < 45) return 'waiting since just now';
  const m = Math.round(s / 60);
  if (m < 60) return `waiting ${m} min`;
  const h = Math.round(m / 60);
  if (h < 36) return `waiting ${h} h`;
  return `waiting ${Math.round(h / 24)} d`;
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
export const TASK_TYPES: readonly TaskType[] = [
  'feature',
  'bug',
  'chore',
  'research',
  'design',
  'test',
  'merge',
  'request',
];

export interface BoardFilter {
  /** Milestone id, `none` (no milestone) or null (all). */
  milestone: string | null;
  source: string | null;
  label: string | null;
  mode: string | null;
  /** Task type, e.g. `research` (task VM-224: the research tasks side runs take). */
  type: TaskType | null;
  q: string;
  /** Only blocked / waiting tasks (`?stuck=1`, task 535). */
  stuck: boolean;
  showCancelled: boolean;
  /** Tasks of one work cycle (`?cycle=14`, VM-1647); null = all. */
  cycle: number | null;
  /** Tasks of one priority 0–3 (`?priority=1`, VM-2214: the simple-mode Filters panel); absent = all. */
  priority?: number;
}

export const NO_FILTER: BoardFilter = {
  milestone: null,
  source: null,
  label: null,
  mode: null,
  type: null,
  q: '',
  stuck: false,
  showCancelled: false,
  cycle: null,
};

/** Board filter from the URL (`?milestone=&source=&label=&mode=&type=&q=&stuck=1&cancelled=1&cycle=`). */
export function parseFilter(params: URLSearchParams): BoardFilter {
  const get = (k: string) => params.get(k) || null;
  const source = get('source');
  const mode = get('mode');
  const type = get('type');
  const cycle = Number(get('cycle'));
  const priority = get('priority') === null ? NaN : Number(get('priority'));
  return {
    milestone: get('milestone'),
    source: source && (SOURCE_KINDS as readonly string[]).includes(source) ? source : null,
    label: get('label'),
    mode: mode && (TASK_MODES as readonly string[]).includes(mode) ? mode : null,
    type: type && (TASK_TYPES as readonly string[]).includes(type) ? (type as TaskType) : null,
    q: params.get('q') ?? '',
    stuck: params.get('stuck') === '1',
    showCancelled: params.get('cancelled') === '1',
    cycle: Number.isInteger(cycle) && cycle > 0 ? cycle : null,
    ...(Number.isInteger(priority) && priority >= 0 && priority <= 3 ? { priority } : {}),
  };
}

/** `found`: ids of the tasks with the search text, descriptions included (the master's answer; cards have none). */
export function matchesFilter(t: BoardTask, f: BoardFilter, found?: ReadonlySet<string>): boolean {
  if (!f.showCancelled && t.status === 'cancelled') return false;
  if (f.milestone === 'none' ? t.milestone_id !== null : f.milestone && t.milestone_id !== f.milestone) return false;
  if (f.source && sourceKind(t.source) !== f.source) return false;
  if (f.label && !t.labels.includes(f.label)) return false;
  if (f.mode && t.mode !== f.mode) return false;
  if (f.type && t.type !== f.type) return false;
  if (f.stuck && t.status !== 'blocked' && t.status !== 'waiting') return false;
  if (f.cycle !== null && t.cycle_seq !== f.cycle) return false;
  if (f.priority !== undefined && t.priority !== f.priority) return false;
  const q = f.q.trim().toLowerCase();
  if (q && !found?.has(t.id) && !`${t.key} ${t.title} ${t.description ?? ''}`.toLowerCase().includes(q)) return false;
  return true;
}

export function isFiltered(f: BoardFilter): boolean {
  return Boolean(
    f.milestone ||
    f.source ||
    f.label ||
    f.mode ||
    f.type ||
    f.stuck ||
    f.cycle !== null ||
    f.priority !== undefined ||
    f.q.trim(),
  );
}

/** Whether `f` may match closed tasks the first load left out ("Blocked / waiting" tasks are all open). */
export const needsOlder = (f: BoardFilter): boolean => !f.stuck && (f.showCancelled || isFiltered(f));

/** One active filter as a removable chip (VM-1441): its URL key and its text ("Milestone: M5"). */
export interface ActiveFilter {
  key: 'milestone' | 'cycle' | 'priority' | 'source' | 'label' | 'mode' | 'type' | 'stuck' | 'cancelled';
  text: string;
}

/**
 * The filters the Filters popover holds that are on, in its order (the search has its own box). `msKey` names a
 * milestone id by its key; an unknown id shows as "Milestone: ?".
 */
export function activeFilters(f: BoardFilter, msKey: ReadonlyMap<string, string>): ActiveFilter[] {
  const out: ActiveFilter[] = [];
  if (f.milestone)
    out.push({
      key: 'milestone',
      text: f.milestone === 'none' ? 'No milestone' : `Milestone: ${msKey.get(f.milestone) ?? '?'}`,
    });
  if (f.cycle !== null) out.push({ key: 'cycle', text: `Cycle ${f.cycle}` });
  if (f.priority !== undefined) out.push({ key: 'priority', text: `Priority: ${priorityWord(f.priority)}` });
  if (f.source) out.push({ key: 'source', text: `Source: ${f.source}` });
  if (f.label) out.push({ key: 'label', text: `Label: ${f.label}` });
  if (f.mode) out.push({ key: 'mode', text: `Mode: ${f.mode}` });
  if (f.type) out.push({ key: 'type', text: `Type: ${f.type}` });
  if (f.stuck) out.push({ key: 'stuck', text: 'Blocked / waiting' });
  if (f.showCancelled) out.push({ key: 'cancelled', text: 'Cancelled shown' });
  return out;
}

/** URL keys of the filters `isFiltered` reports ("Clear filters" removes them; view, task and cancelled stay). */
export const FILTER_KEYS = ['milestone', 'cycle', 'priority', 'source', 'label', 'mode', 'type', 'q', 'stuck'] as const;

/** The board's search params without any filter (task 336: one update, not one per key from stale params). */
export function clearedFilters(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const k of FILTER_KEYS) next.delete(k);
  return next;
}

/** The work cycles the project's tasks belong to, newest first (VM-1647). */
export function allCycles(tasks: readonly BoardTask[]): number[] {
  return [...new Set(tasks.flatMap((t) => (typeof t.cycle_seq === 'number' ? [t.cycle_seq] : [])))].sort(
    (a, b) => b - a,
  );
}

/** Every label used in the project, sorted. */
export function allLabels(tasks: readonly BoardTask[]): string[] {
  return [...new Set(tasks.flatMap((t) => t.labels))].sort((a, b) => a.localeCompare(b));
}

// ── Form ↔ bodies ──────────────────────────────────────────────────────────────────────────────────────────────

/** The create / edit form's state: plain strings, as the inputs hold them. */
export interface TaskForm {
  title: string;
  description: string;
  /** One criterion per line, its further lines indented (`criteriaText`). */
  acceptance: string;
  type: TaskType;
  priority: number;
  /** S/M/L (VM-1659). */
  size: TaskSize;
  milestone_id: string;
  /** Comma-separated. */
  labels: string;
  /** Repo paths the task will change (VM-1643): globs, one per line or comma-separated ({@link pathList}). */
  paths: string;
  /** Extra checks on top of the standard verification (VM-1746). */
  verification: string;
  /** Test run of document-only work (VM-2736); '' = by the task's type. */
  test_run: '' | 'always' | 'if-needed';
  mode: 'dev' | 'test' | 'any';
  owner_review: boolean;
  /** Comma- or space-separated task keys. */
  depends_on: string;
  /** Task key or empty. */
  parent: string;
  max_attempts: number;
  /** Create only. */
  status: 'ready' | 'backlog' | 'later';
  /** Create only, `status` later (VM-2827): what it waits for and who gets it then. */
  later: LaterForm;
  /** Create only (VM-2827): the id of another project that gets it as a request; '' = this one. */
  to_project: string;
  /** With `to_project`: the key of the task that waits for the request, or empty. */
  ref_task: string;
  /** Account, model and effort of the task's dev runs (VM-1913). */
  run_profile: RunProfileForm;
  /** What the node of its runs must have (VM-2826). */
  requirements: RequirementsForm;
  /** Its research or design run may file ready tasks (VM-2826). */
  allow_tasks: boolean;
  /** Key of the task its findings go to (VM-2849, `for_task_id`), or empty. */
  for_task: string;
}

/** A follow-up's trigger as the inputs hold it (VM-2827). */
export interface LaterForm {
  event: FollowupView['kind'];
  /** Task key (merged, deployed). */
  task: string;
  /** Pipeline name (deployed); '' = any deploy. */
  pipeline: string;
  /** Inbox item id (answered). */
  item: string;
  for: FollowupView['for'];
}

const EMPTY_LATER: LaterForm = { event: 'merged', task: '', pipeline: '', item: '', for: 'dev' };

/** `requirements` as the inputs hold them. */
export interface RequirementsForm {
  /** Comma-separated `key=value`. */
  labels: string;
  /** Comma-separated device labels. */
  devices: string;
  /** Test devices by their properties (VM-3129): `os=android, api>=30`, several separated by `;`. */
  test_devices: string;
  /** GPU count; '' = none needed. */
  gpus: string;
  gpu_vendor: '' | GpuVendor;
  /** Least VRAM per GPU in MB; '' = any. */
  gpu_vram: string;
  /** The run's own VRAM limit: no input, kept as stored. */
  gpu_limit: number | null;
}

export const EMPTY_REQUIREMENTS: RequirementsForm = {
  labels: '',
  devices: '',
  test_devices: '',
  gpus: '',
  gpu_vendor: '',
  gpu_vram: '',
  gpu_limit: null,
};
type GpuVendor = NonNullable<GpuRequest['vendor']>;

export const EMPTY_FORM: TaskForm = {
  title: '',
  description: '',
  acceptance: '',
  type: 'feature',
  priority: 2,
  size: 'M',
  milestone_id: '',
  labels: '',
  paths: '',
  verification: '',
  test_run: '',
  mode: 'any',
  owner_review: false,
  depends_on: '',
  parent: '',
  max_attempts: 3,
  status: 'ready',
  later: EMPTY_LATER,
  to_project: '',
  ref_task: '',
  run_profile: EMPTY_PROFILE,
  requirements: EMPTY_REQUIREMENTS,
  allow_tasks: false,
  for_task: '',
};

/** Whether the form differs from what it opened with; text of only spaces and line breaks is no input (VM-2529). */
export function formDirty(before: TaskForm, now: TaskForm): boolean {
  const flat = (f: TaskForm) => JSON.stringify(f, (_, v: unknown) => (typeof v === 'string' ? v.trim() : v));
  return flat(before) !== flat(now);
}

const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
/** Globs split at line breaks and commas (VM-2532); a comma in braces (`{web,cli}/**`) belongs to the glob. */
export function pathList(s: string): string[] {
  let depth = 0;
  let out = '';
  for (const c of s) {
    // An unclosed brace ends with its line.
    if (c === '\n') depth = 0;
    else if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    out += c === ',' && depth === 0 ? '\n' : c;
  }
  return lines(out);
}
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

/** The Test run choices of the task form and drawer (VM-2736). */
export const TEST_RUN_LABEL: Record<TaskForm['test_run'], string> = {
  '': 'By task type',
  always: 'Always',
  'if-needed': 'Not when only documents changed',
};

/** `test_verification` as the form's choice. */
export function testRunOf(t: Pick<Task, 'test_verification'>): TaskForm['test_run'] {
  return t.test_verification == null ? '' : t.test_verification ? 'always' : 'if-needed';
}

const testVerification = (v: TaskForm['test_run']): boolean | null => (v === '' ? null : v === 'always');

/** `requirements` as the form's inputs. */
export function requirementsFormOf(req: TaskRequirements | null | undefined): RequirementsForm {
  return {
    labels: Object.entries(req?.labels ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(', '),
    devices: (req?.devices ?? []).join(', '),
    test_devices: (req?.test_devices ?? []).map(formatDeviceRequirement).join('; '),
    gpus: req?.gpu ? String(req.gpu.count) : '',
    gpu_vendor: req?.gpu?.vendor ?? '',
    gpu_vram: req?.gpu?.min_vram_mb ? String(req.gpu.min_vram_mb) : '',
    gpu_limit: req?.gpu?.vram_mb ?? null,
  };
}

/** The test devices asked for by their properties, or what is wrong with the text. */
function testDevicesOf(text: string): { wants: TestDeviceRequirement[]; problem?: string } {
  try {
    const wants = parseDeviceRequirements(text);
    return wants.length > MAX_TEST_DEVICE_REQUIREMENTS
      ? { wants: [], problem: `At most ${MAX_TEST_DEVICE_REQUIREMENTS} test devices.` }
      : { wants };
  } catch (err) {
    return { wants: [], problem: `Test devices: ${(err as Error).message}` };
  }
}

/**
 * The form's requirements as the API takes them; `{}` = none. Entries that are not `key=value` and test devices that
 * cannot be read are left out.
 */
export function requirementsBody(f: RequirementsForm): TaskRequirements {
  const labels = Object.fromEntries(
    labelList(f.labels)
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()] as const)
      .filter(([k, v]) => k && v),
  );
  const devices = labelList(f.devices);
  const { wants } = testDevicesOf(f.test_devices);
  const count = Number(f.gpus.trim());
  return {
    ...(Object.keys(labels).length ? { labels } : {}),
    ...(devices.length ? { devices } : {}),
    ...(wants.length ? { test_devices: wants } : {}),
    ...(count
      ? {
          gpu: {
            count,
            ...(f.gpu_vendor ? { vendor: f.gpu_vendor } : {}),
            ...(f.gpu_vram.trim() ? { min_vram_mb: Number(f.gpu_vram) } : {}),
            ...(f.gpu_limit ? { vram_mb: f.gpu_limit } : {}),
          },
        }
      : {}),
  };
}

const wholeNumber = (s: string, max: number) => /^\d+$/.test(s.trim()) && Number(s) >= 1 && Number(s) <= max;

function requirementsProblem(f: RequirementsForm): { field: FormField; message: string } | null {
  const wrong = labelList(f.labels).find((l) => !/^[^=\s][^=]*=\s*\S/.test(l));
  if (wrong) return { field: 'req_labels', message: `Write node labels as name=value, not “${wrong}”.` };
  const { problem } = testDevicesOf(f.test_devices);
  if (problem) return { field: 'req_test_devices', message: problem };
  if (f.gpus.trim() && !wholeNumber(f.gpus, 16))
    return { field: 'req_gpus', message: 'GPUs must be 1 to 16, or empty.' };
  if (f.gpus.trim() && f.gpu_vram.trim() && !wholeNumber(f.gpu_vram, Number.MAX_SAFE_INTEGER))
    return { field: 'req_vram', message: 'VRAM must be a whole number of MB, or empty.' };
  return null;
}

const sameRequirements = (a: RequirementsForm, b: RequirementsForm) =>
  JSON.stringify(requirementsBody(a)) === JSON.stringify(requirementsBody(b));

/** Task types that answer another task (VM-2849) and whose runs may be allowed to file ready tasks (VM-2826). */
export const FILES_TASKS_TYPES: ReadonlySet<TaskType> = new Set(['research', 'design']);

/** The form with the task ids left in Depends on, Parent and Findings go to as keys, where `keyOf` knows them (VM-2533). */
export function withTaskKeys(f: TaskForm, keyOf: (id: string) => string | undefined): TaskForm {
  const keyed = (text: string) => text.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, (id) => keyOf(id) ?? id);
  return { ...f, depends_on: keyed(f.depends_on), parent: keyed(f.parent), for_task: keyed(f.for_task) };
}

/** Form state of an existing task; `keyOf` turns dependency / parent ids into keys (falls back to the id). */
export function formOf(t: Task, keyOf: (id: string) => string | undefined = () => undefined): TaskForm {
  return {
    title: t.title,
    description: t.description,
    acceptance: criteriaText(t.acceptance),
    type: t.type,
    priority: t.priority,
    size: t.size ?? 'M',
    milestone_id: t.milestone_id ?? '',
    labels: t.labels.join(', '),
    paths: (t.paths ?? []).join('\n'),
    verification: t.verification ?? '',
    test_run: testRunOf(t),
    mode: t.mode,
    owner_review: t.owner_review,
    depends_on: t.depends_on.map((id) => keyOf(id) ?? id).join(', '),
    parent: t.parent_id ? (keyOf(t.parent_id) ?? t.parent_id) : '',
    max_attempts: t.max_attempts,
    status: t.status === 'backlog' ? 'backlog' : 'ready',
    later: EMPTY_LATER,
    to_project: '',
    ref_task: '',
    run_profile: profileFormOf(t.run_profile),
    requirements: requirementsFormOf(t.requirements),
    allow_tasks: t.allow_tasks ?? false,
    for_task: t.for_task_id ? (keyOf(t.for_task_id) ?? t.for_task_id) : '',
  };
}

/** Client-side checks before a request (the master validates again). Returns an error message or null. */
/** The form field a validation problem belongs to (VM-418: the error shows at that field). */
export type FormField =
  | 'title'
  | 'labels'
  | 'max_attempts'
  | 'req_labels'
  | 'req_test_devices'
  | 'req_gpus'
  | 'req_vram'
  | 'later_task'
  | 'later_item';

/** The first validation problem with its field, or null. */
export function formProblem(f: TaskForm): { field: FormField; message: string } | null {
  const title = f.title.trim();
  if (!title) return { field: 'title', message: 'The title is required.' };
  if (title.length > 200) return { field: 'title', message: 'The title is at most 200 characters.' };
  // A request has none of the fields below; what they held before the project was chosen is not sent.
  if (f.to_project) return null;
  if (labelList(f.labels).some((l) => l.length > 50))
    return { field: 'labels', message: 'Labels are at most 50 characters each.' };
  if (!Number.isInteger(f.max_attempts) || f.max_attempts < 1)
    return { field: 'max_attempts', message: 'Max attempts must be 1 or more.' };
  const req = requirementsProblem(f.requirements);
  if (req || f.status !== 'later') return req;
  if (f.later.event === 'answered')
    return f.later.item ? null : { field: 'later_item', message: 'Pick the inbox item to wait for.' };
  return f.later.task ? null : { field: 'later_task', message: 'Pick the task to wait for.' };
}

export function validateForm(f: TaskForm): string | null {
  return formProblem(f)?.message ?? null;
}

export function createBody(f: TaskForm): TaskCreate {
  const body: TaskCreate = {
    title: f.title.trim(),
    type: f.type,
    priority: f.priority,
    ...(f.size !== 'M' ? { size: f.size } : {}),
    mode: f.mode,
    status: f.status === 'ready' ? 'ready' : 'backlog',
    source: 'owner',
    owner_review: f.owner_review,
  };
  if (f.description.trim()) body.description = f.description;
  const acc = parseCriteria(f.acceptance);
  if (acc.length) body.acceptance = acc;
  if (f.milestone_id) body.milestone_id = f.milestone_id;
  const labels = labelList(f.labels);
  if (labels.length) body.labels = labels;
  const paths = pathList(f.paths);
  if (paths.length) body.paths = paths;
  if (f.verification.trim()) body.verification = f.verification.trim();
  if (f.test_run) body.test_verification = testVerification(f.test_run);
  const deps = list(f.depends_on);
  if (deps.length) body.depends_on = deps;
  if (f.parent.trim()) body.parent_id = f.parent.trim();
  if (f.max_attempts !== EMPTY_FORM.max_attempts) body.max_attempts = f.max_attempts;
  const profile = profileBody(f.run_profile);
  if (profile) body.run_profile = profile;
  const requirements = requirementsBody(f.requirements);
  if (Object.keys(requirements).length) body.requirements = requirements;
  // Ticked for a research task that then became another type: the box is gone, so is its answer.
  if (f.allow_tasks && FILES_TASKS_TYPES.has(f.type)) body.allow_tasks = true;
  if (f.for_task && FILES_TASKS_TYPES.has(f.type)) body.for_task_id = f.for_task;
  return body;
}

/** The body of a follow-up (VM-2827): the task's fields and its trigger; refused when the event is over. */
export function followupBody(f: TaskForm): FollowupCreate {
  const { status: _status, source: _source, ...task } = createBody(f);
  const { event, task: key, pipeline, item } = f.later;
  const when = event === 'answered' ? item : `${key}${event === 'deployed' && pipeline ? `@${pipeline}` : ''}`;
  return { ...task, when: `${event}:${when}`, for: f.later.for, refuse_held: true };
}

/** Statuses of a task that may wait for a request (master `REQUEST_WAIT_FROM`). */
export const REQUEST_ASKING: ReadonlySet<TaskStatus> = new Set(['backlog', 'ready', 'in_progress']);

/** The body of a request to another project (VM-2827). */
export function requestBody(f: TaskForm) {
  const acceptance = parseCriteria(f.acceptance);
  return {
    to_project: f.to_project,
    title: f.title.trim(),
    priority: f.priority,
    ...(f.description.trim() ? { description: f.description } : {}),
    ...(acceptance.length ? { acceptance } : {}),
    ...(f.ref_task ? { ref_task: f.ref_task } : {}),
  };
}

/** What a follow-up waits for, in words: "Waits until SH-1 is merged". */
export function followupText(f: Pick<FollowupView, 'kind' | 'env' | 'ref'>): string {
  if (f.kind === 'answered') return `Waits until “${f.ref?.title ?? 'a deleted inbox item'}” is answered`;
  const task = f.ref?.key ?? 'a deleted task';
  if (f.kind === 'merged') return `Waits until ${task} is merged`;
  return `Waits until ${task} is deployed${f.env ? ` by ${f.env}` : ''}`;
}

/** Only the fields the form changed (PATCH semantics); empty object = nothing to save. */
export function patchBody(before: TaskForm, after: TaskForm): TaskPatch {
  const p: TaskPatch = {};
  if (after.title.trim() !== before.title.trim()) p.title = after.title.trim();
  if (after.description !== before.description) p.description = after.description;
  const acc = parseCriteria(after.acceptance);
  if (!sameCriteria(acc, parseCriteria(before.acceptance))) p.acceptance = acc;
  if (after.type !== before.type) p.type = after.type;
  if (after.priority !== before.priority) p.priority = after.priority;
  if (after.size !== before.size) p.size = after.size;
  if (after.milestone_id !== before.milestone_id) p.milestone_id = after.milestone_id || null;
  const labels = labelList(after.labels);
  if (labels.join('\n') !== labelList(before.labels).join('\n')) p.labels = labels;
  const paths = pathList(after.paths);
  if (paths.join('\n') !== pathList(before.paths).join('\n')) p.paths = paths;
  if (after.verification.trim() !== before.verification.trim()) p.verification = after.verification.trim() || null;
  if (after.test_run !== before.test_run) p.test_verification = testVerification(after.test_run);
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
  if (!sameProfile(before.run_profile, after.run_profile)) p.run_profile = profileBody(after.run_profile);
  if (!sameRequirements(before.requirements, after.requirements)) p.requirements = requirementsBody(after.requirements);
  if (after.allow_tasks !== before.allow_tasks) p.allow_tasks = after.allow_tasks;
  if (after.for_task !== before.for_task) p.for_task_id = after.for_task || null;
  return p;
}

// ── Flows (what the screen calls; tests drive them against a fake master) ───────────────────────────────────────

/** The waiting follow-ups of a project (VM-2827). */
export const followupsKey = (projectId: string) => ['tasks', 'followups', projectId] as const;

/** The open lanes of a project (`useLanes`). */
export const lanesKey = (projectId: string) => ['lanes', projectId] as const;

/** The open lanes with `saved` in place of its older copy (a lane missing from the list stays missing). */
export function withSavedLane(lanes: readonly LaneView[] | undefined, saved: LaneView): LaneView[] | undefined {
  return lanes?.map((l) => (l.key === saved.key ? saved : l));
}

/**
 * After a lane PATCH (VM-1308): its answer goes into the lanes cache at once, so the next change sends the new
 * `If-Match` version instead of the old one (a click right after another one got a conflict), and the returned promise
 * keeps the mutation pending until the lanes and the board are fetched again.
 */
export function laneSaved(client: QueryClient, projectId: string, saved: LaneView): Promise<unknown> {
  client.setQueryData<LaneView[]>(lanesKey(projectId), (old) => withSavedLane(old, saved));
  return Promise.all([
    client.invalidateQueries({ queryKey: lanesKey(projectId) }),
    client.invalidateQueries({ queryKey: boardKey(projectId) }),
  ]);
}
export const taskKey = (id: string) => ['tasks', 'one', id] as const;

/**
 * Creates what the form asks for: a task, a follow-up (`status` later) or a request to another project (VM-2827), whose
 * task lives there. `allowDuplicate`: create it after a `possible_duplicate` warning (task VM-1021).
 */
export async function createTask(
  projectId: string,
  form: TaskForm,
  client: BoardClient = defaultApi,
  allowDuplicate = false,
): Promise<Task> {
  if (form.to_project) {
    const r = await client.ops.createRequest({ params: { id: projectId }, body: requestBody(form) });
    return (r as CrossProjectRequestResult).request;
  }
  if (form.status === 'later') {
    const r = await client.ops.addFollowup({ params: { id: projectId }, body: followupBody(form) });
    return (r as FollowupCreated).task;
  }
  const body = { ...createBody(form), ...(allowDuplicate ? { allow_duplicate: true } : {}) };
  return client.ops.createTask({ params: { id: projectId }, body }) as Promise<Task>;
}

/** Why a follow-up was refused (VM-2827): its event already happened or never can; null for any other error. */
export function settledEvent(err: unknown): string | null {
  const e = err as { code?: unknown; message?: string; details?: { reason?: unknown } } | null;
  const reason = e?.code === 'conflict' ? e.details?.reason : undefined;
  if (reason !== 'already_happened' && reason !== 'cannot_happen') return null;
  return `${(e?.message ?? '').replace(/^./, (c) => c.toUpperCase())}.`;
}

/** An open task a new one looks like (`possible_duplicate` details, task VM-1021). */
export interface DuplicateCandidate {
  key: string;
  title: string;
  status: string;
  score: number;
}

/** The candidates of a `possible_duplicate` answer, else null. */
export function duplicateCandidates(err: unknown): DuplicateCandidate[] | null {
  const e = err as { code?: unknown; details?: { candidates?: unknown } } | null;
  if (!e || e.code !== 'possible_duplicate' || !Array.isArray(e.details?.candidates)) return null;
  return e.details.candidates as DuplicateCandidate[];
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
  unready: 'unreadyTask',
  cancel: 'cancelTask',
  release: 'releaseTask',
} as const satisfies Record<TaskAction, string>;

/** Runs a status action with If-Match. */
export async function actOnTask(
  task: Pick<Task, 'id' | 'version'>,
  action: TaskAction,
  note?: string,
  client: BoardClient = defaultApi,
  /** Cancel: the task it duplicates; verify: without a browser check (VM-2826). */
  extra: { duplicate_of?: string; no_browser?: boolean } = {},
): Promise<Task> {
  const body = { ...(note?.trim() ? { note: note.trim() } : {}), ...extra };
  return (await client.ops[ACTION_OP[action]]({ params: { id: task.id }, body }, { ifVersion: task.version })) as Task;
}

/** Moves a task to a column: the one legal action, or throws with the reason (never sends an illegal move). */
export function moveTask(
  task: BoardTask,
  to: TaskStatus,
  note?: string,
  client: BoardClient = defaultApi,
): Promise<Task> {
  const m = moveFor(task, to);
  if (!m.ok) return Promise.reject(new Error(m.reason));
  return actOnTask(task, m.action, note, client);
}

/** Replaces (or adds) a task in a list. */
export function upsert(list: readonly BoardTask[], t: BoardTask): BoardTask[] {
  return list.some((x) => x.id === t.id) ? list.map((x) => (x.id === t.id ? t : x)) : [...list, t];
}

/** Inbox state of a task assumption (task VM-97): waiting, confirmed (OK), changed, auto-confirmed, or dismissed. */
export type AssumptionState = 'open' | 'ok' | 'changed' | 'auto' | 'dismissed';
export const ASSUMPTION_STATE_LABEL: Record<AssumptionState, string> = {
  open: 'open',
  ok: 'OK',
  changed: 'changed',
  auto: 'auto',
  dismissed: 'dismissed',
};

/** An assumption pill's text (VM-2214): simple mode says "to confirm" for open and "accepted" for auto. */
export function assumptionLabel(state: AssumptionState, mode: UiMode): string {
  if (mode === 'simple' && state === 'open') return 'to confirm';
  if (mode === 'simple' && state === 'auto') return 'accepted';
  return ASSUMPTION_STATE_LABEL[state];
}

/** The pause-after item's text (VM-2214): "Stop after this task" in simple mode. */
export function pauseAfterLabel(mode: UiMode): string {
  return mode === 'simple' ? 'Stop after this task' : 'Pause after this';
}

/** The Filters panel's filters per mode (VM-2214): simple mode offers status, priority, label and milestone only. */
export const BOARD_FILTER_FIELDS = [
  'milestone',
  'cycle',
  'priority',
  'source',
  'mode',
  'type',
  'label',
  'status',
] as const;
export type BoardFilterField = (typeof BOARD_FILTER_FIELDS)[number];

export function boardFilterFields(mode: UiMode): ReadonlySet<BoardFilterField> {
  return new Set<BoardFilterField>(
    mode === 'simple'
      ? ['milestone', 'priority', 'label', 'status']
      : BOARD_FILTER_FIELDS.filter((f) => f !== 'priority'),
  );
}

/**
 * The inbox item an assumption came with (`… (inbox <id>; …)`, `vibem assume` or a question's default) and its
 * state; null when the assumption has no item (recorded before task VM-97) or the item is not loaded.
 */
export function assumptionState(
  text: string,
  items: readonly Pick<InboxItem, 'id' | 'status' | 'answer' | 'default_option'>[],
): { id: string; state: AssumptionState } | null {
  const id = /\(inbox ([0-9A-Z]{26});/.exec(text)?.[1];
  const item = id ? items.find((i) => i.id === id) : undefined;
  if (!item) return null;
  const a = item.answer;
  const state: AssumptionState =
    item.status === 'open'
      ? 'open'
      : !a
        ? 'dismissed'
        : a.by === 'auto'
          ? 'auto'
          : a.option === item.default_option && !a.text
            ? 'ok'
            : 'changed';
  return { id: item.id, state };
}

/**
 * An assumption as the drawer shows it next to its state pill (task VM-97): without the `Answered: ` prefix and the
 * `(inbox <id>; …)` marker; an owner's change keeps its details ("changed by the owner: …; revisit in KEY").
 */
export function assumptionText(text: string): string {
  const body = text.startsWith('Answered: ') ? text.slice('Answered: '.length) : text;
  const m = /\s*\(inbox [0-9A-Z]{26}; ([^]*)\)$/.exec(body);
  if (!m) return body;
  const rest = m[1]!;
  const head = body.slice(0, m.index);
  return /^changed\b/.test(rest) ? `${head} — ${rest}` : head;
}

/** Done on phones (VM-1628): folded to its header; then the latest N; then all ("Older…"). */
export const PHONE_DONE_FIRST = 20;
export type PhoneDone = 'folded' | 'latest' | 'all';

/**
 * The phone Kanban's groups (design VM-1598 Q2, task VM-1628): one column grouped in the order of what moves — In
 * progress, Review, then the other columns as they are (To do, or Classic's backlog/ready/blocked/waiting), Done and
 * Cancelled last.
 */
export function phoneGroups<V extends { column: Pick<BoardColumn, 'id' | 'target'> }>(views: readonly V[]): V[] {
  const rank = (v: V, i: number) =>
    v.column.target === 'in_progress'
      ? -2
      : v.column.target === 'review'
        ? -1
        : v.column.target === 'done'
          ? 1000
          : v.column.target === 'cancelled'
            ? 1001
            : i;
  return views
    .map((v, i) => [v, rank(v, i)] as const)
    .sort((a, b) => a[1] - b[1])
    .map(([v]) => v);
}

// ── Simple mode (VM-2199, research VM-2180 task B) ───────────────────────────────────────────────────────────
// Pure deciders of what the board card, the task drawer and the New task form show in each interface mode. Expert mode
// keeps every element and today's wording; simple mode leaves out run tuning, provenance and git internals.

/** Priority 0–3 in plain words (simple mode). */
export const PRIORITY_WORDS = ['Urgent', 'High', 'Normal', 'Low'] as const;

/** The priority as a word: `Urgent` … `Low` (out-of-range values clamp). */
export function priorityWord(p: number): string {
  return PRIORITY_WORDS[Math.min(3, Math.max(0, Math.round(p)))]!;
}

/** The priority select's option text: `P0 urgent`, `P1`… in expert mode; `Urgent`… in simple mode. */
export function priorityOption(p: number, mode: UiMode): string {
  return mode === 'simple' ? priorityWord(p) : `P${p}${p === 0 ? ' urgent' : ''}`;
}

/** What a board card shows besides key, title and flags. */
export interface CardMeta {
  /** The priority pill's text; null = no pill (Normal in simple mode). */
  priority: string | null;
  /** The source in the last line (agent / project:…; the owner's own tasks name none). */
  source: boolean;
  /** The cost: always when there is one, or only an outlier. */
  cost: 'always' | 'outlier';
  /** Run mode, attempt counter, lane badge, run profile badge, "no node runs …" note. */
  mode: boolean;
  attempts: boolean;
  lane: boolean;
  profile: boolean;
  modeNowhere: boolean;
  /** "deps 2" (expert: all of them) / "waits for 2" (simple: those that still hold it); null when there are none. */
  deps: string | null;
}

/**
 * Task id → how many of its dependencies still hold it (VM-2606), for tasks with dependencies. The scheduler's rule
 * (`dependencySatisfied` in the master): done or in review is met, a design only once it is done; a cancelled one or one
 * the board does not know holds. A task in review is only held from its test run, which a cancelled one does not hold; a
 * closed task waits for nothing.
 */
export function heldByIndex(
  tasks: readonly Pick<Task, 'id' | 'type' | 'status' | 'depends_on'>[],
): ReadonlyMap<string, number> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out = new Map<string, number>();
  for (const t of tasks) {
    if (!t.depends_on.length) continue;
    const closed = t.status === 'done' || t.status === 'cancelled';
    const holds = (id: string) => {
      const dep = byId.get(id);
      if (!dep) return true;
      if (dep.status === 'cancelled') return t.status !== 'review' || dep.type === 'merge';
      return dep.status !== 'done' && (dep.type === 'design' || dep.status !== 'review');
    };
    out.set(t.id, closed ? 0 : t.depends_on.filter(holds).length);
  }
  return out;
}

/** The card's meta for `mode` (the research table, board rows); `held`: its dependencies that still hold it. */
export function cardMeta(
  task: Pick<Task, 'priority' | 'depends_on'>,
  mode: UiMode,
  held = task.depends_on.length,
): CardMeta {
  const n = task.depends_on.length;
  if (mode !== 'simple') {
    return {
      priority: `P${task.priority}`,
      source: true,
      cost: 'always',
      mode: true,
      attempts: true,
      lane: true,
      profile: true,
      modeNowhere: true,
      deps: n ? `deps ${n}` : null,
    };
  }
  return {
    priority: task.priority === 2 ? null : priorityWord(task.priority),
    source: false,
    cost: 'outlier',
    mode: false,
    attempts: false,
    lane: false,
    profile: false,
    modeNowhere: false,
    deps: held ? `waits for ${held}` : null,
  };
}

/** The task drawer's fields, in their order. */
export const DRAWER_FIELDS = [
  'lane',
  'type',
  'priority',
  'size',
  'source',
  'trust',
  'mode',
  'milestone',
  'labels',
  'paths',
  'owner_review',
  'test_run',
  'run_profile',
  'model_override',
  'requirements',
  'attempts',
  'cost',
  'parent',
  'filed_for',
  'research',
  'files_tasks',
  'waiting_on',
  'run_wait',
  'not_tested',
  'pre_gate',
  'git_links',
  'created',
  'updated',
  'started',
  'done',
] as const;
export type DrawerFieldKey = (typeof DRAWER_FIELDS)[number];

/** Expert-only drawer fields: scheduling, provenance, run tuning and git internals. */
const EXPERT_FIELDS: ReadonlySet<DrawerFieldKey> = new Set([
  'lane',
  'size',
  'source',
  'mode',
  'paths',
  'test_run',
  'run_profile',
  'model_override',
  'requirements',
  'attempts',
  'pre_gate',
]);

/**
 * The fields the drawer shows for `task` in `mode`: a value that is only the default (feature, P2, size M, owner, any, no
 * milestone, no labels, no owner review, no attempt yet) is left out in both modes (VM-2755), and simple mode leaves out
 * the expert-only fields. The drawer itself still drops the ones the task has no value for (no paths, no parent…).
 */
export function drawerFields(
  task: Pick<
    Task,
    | 'type'
    | 'priority'
    | 'milestone_id'
    | 'labels'
    | 'owner_review'
    | 'size'
    | 'source'
    | 'mode'
    | 'attempts'
    | 'requirements'
  >,
  mode: UiMode,
): ReadonlySet<DrawerFieldKey> {
  const isDefault: Partial<Record<DrawerFieldKey, boolean>> = {
    type: task.type === 'feature',
    priority: task.priority === 2,
    size: (task.size ?? 'M') === 'M',
    source: task.source === 'owner',
    mode: task.mode === 'any',
    milestone: !task.milestone_id,
    labels: task.labels.length === 0,
    owner_review: !task.owner_review,
    attempts: task.attempts === 0,
    requirements: !hasRequirements(task.requirements),
  };
  return new Set(DRAWER_FIELDS.filter((f) => !isDefault[f] && (mode !== 'simple' || !EXPERT_FIELDS.has(f))));
}

/** The drawer's sections besides the fields: titles and which ones show or fold. */
export interface DrawerSections {
  handoffTitle: string;
  ownerReviewLabel: string;
  commits: boolean;
  /** Dependencies only when the task has some (or is needed by some). */
  dependenciesWhenSet: boolean;
}

export function drawerSections(mode: UiMode): DrawerSections {
  const simple = mode === 'simple';
  return {
    handoffTitle: simple ? "Agent's report" : 'Handoff',
    ownerReviewLabel: simple ? 'Check before done' : 'Owner review',
    commits: !simple,
    dependenciesWhenSet: simple,
  };
}

/** More of the drawer per mode (VM-2214, rest of VM-2180 page B): section titles, Pause after this, Run on it. */
export interface DrawerExtras {
  acceptanceTitle: string;
  /** Under that title when the task has none. */
  noAcceptance: string;
  verificationTitle: string;
  assumptionsTitle: string;
  /** Run on it: the mode pill and the model id of the run working on the task (expert only). */
  runDetail: boolean;
}

export function drawerExtras(mode: UiMode): DrawerExtras {
  const simple = mode === 'simple';
  return {
    acceptanceTitle: plainTerm('Acceptance', mode),
    noAcceptance: simple ? 'Nothing set yet.' : 'No acceptance criteria.',
    verificationTitle: simple ? 'Extra checks' : 'Verification',
    assumptionsTitle: plainTerm('Assumptions', mode),
    runDetail: !simple,
  };
}

/**
 * The status buttons beside the run button in the task's action row (VM-2755): Mark done, and Reject for a task in
 * review; a task that cannot be marked done (done, cancelled) leads with its first move. Everything else is under ⋯.
 */
export function drawerActions(task: Pick<Task, 'status' | 'owner_review'>): {
  shown: TaskAction[];
  more: TaskAction[];
} {
  const legal = legalActions(task);
  const main = legal.filter((a) => a === 'done' || (a === 'reject' && task.status === 'review'));
  const shown = main.length ? main : BAR_FIRST.filter((a) => legal.includes(a)).slice(0, 1);
  return { shown, more: legal.filter((a) => !shown.includes(a)) };
}

/**
 * An action's button text: simple mode says "Put on hold" for Block (VM-2180 drawer table); marking a task in review done
 * skips its test run, and the button says so (VM-3175; a design waits for its own review, not for a test).
 */
export function actionLabel(a: TaskAction, mode: UiMode, task?: Pick<Task, 'status' | 'type'>): string {
  if (a === 'done' && task?.status === 'review' && task.type !== 'design') return 'Done without test';
  return mode === 'simple' && a === 'block' ? 'Put on hold' : ACTION_LABEL[a];
}

/** A button's tooltip where its text is short: what Done without test skips (VM-3175). */
export function actionHint(a: TaskAction, task: Pick<Task, 'status' | 'type'>): string | undefined {
  return actionLabel(a, 'expert', task) === ACTION_LABEL.done || a !== 'done'
    ? undefined
    : 'Done without a test run; a test run working on it is told to clean up and leave it';
}

/** Title of the dialog an action opens: the words of its button (VM-2509). */
export function actionTitle(a: TaskAction, key: string, mode: UiMode): string {
  return mode === 'simple' && a === 'block' ? `Put ${key} on hold` : `${ACTION_LABEL[a]} ${key}`;
}

/** New task › More fields: the fields of the full form, per mode (simple leaves out the run tuning). */
export const FORM_FIELDS = [
  'type',
  'priority',
  'size',
  'milestone',
  'mode',
  'labels',
  'verification',
  'test_run',
  'paths',
  'depends_on',
  'parent',
  'owner_review',
  'max_attempts',
  'run_profile',
  'requirements',
  'for_task',
  'allow_tasks',
  'status',
  'later',
  'to_project',
] as const;
export type FormFieldKey = (typeof FORM_FIELDS)[number];

const EXPERT_FORM_FIELDS: ReadonlySet<FormFieldKey> = new Set([
  'mode',
  'verification',
  'test_run',
  'paths',
  'max_attempts',
  'run_profile',
  'requirements',
  'for_task',
  'allow_tasks',
  'later',
  'to_project',
]);

/** The full form's fields in `mode` (the short form of simple mode is Title, Description, Acceptance and Priority). */
export function formFields(mode: UiMode): ReadonlySet<FormFieldKey> {
  return new Set(mode === 'simple' ? FORM_FIELDS.filter((f) => !EXPERT_FORM_FIELDS.has(f)) : FORM_FIELDS);
}

/** The fields that stand open above More fields, per mode (VM-2745). */
const OPEN_FORM_FIELDS: Record<UiMode, readonly FormFieldKey[]> = {
  simple: ['priority'],
  expert: ['type', 'priority', 'size', 'milestone'],
};

/** How many of the fields under More fields hold something else than an empty new task has (VM-2745). */
export function moreFieldsSet(form: TaskForm, mode: UiMode, isNew: boolean): number {
  const isSet = (k: FormFieldKey): boolean => {
    if (k === 'status') return isNew && form.status !== EMPTY_FORM.status; // Start in: new tasks only.
    if (k === 'later') return false; // Counted by Start in.
    if (k === 'run_profile') return profileBody(form.run_profile) !== null;
    if (k === 'requirements') return !sameRequirements(form.requirements, EMPTY_REQUIREMENTS);
    const key = k === 'milestone' ? 'milestone_id' : k;
    const v = form[key];
    return (typeof v === 'string' ? v.trim() : v) !== EMPTY_FORM[key];
  };
  return [...formFields(mode)].filter((k) => !OPEN_FORM_FIELDS[mode].includes(k) && isSet(k)).length;
}

const ROUTE_WORDS: Record<TaskType, string> = {
  feature: 'A feature is built',
  bug: 'A bug is fixed',
  chore: 'A chore is done',
  research: 'Research is done',
  design: 'A design is made',
  test: 'A test task is done',
  merge: 'A merge is done',
  request: 'A request is handled',
};

/** The line under Type: 'A feature is built by a dev run.' (VM-2745; the CLI prints `taskRouteText`). */
export function routeSentence(type: string, route: TaskRoute): string {
  const words = ROUTE_WORDS[type as TaskType] ?? `A ${type} task is done`;
  const paths = route.write_paths?.length ? ` that writes only ${route.write_paths.join(', ')}` : '';
  return `${words} by a ${route.mode} run${paths}.`;
}
