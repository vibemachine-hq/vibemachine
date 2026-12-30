/**
 * Inbox grouping, filters and order (task VM-929, design VM-928): pure helpers, unit-tested. Items group by project
 * (global items under *Platform*), then by their first linked task (*Not tied to a task* without one). A card ranks
 * urgent → blocking → soonest auto-answer → oldest; a task group by its best card, a project group by its best task
 * group. *Needs me* vs *FYI* splits the item types; open items that wait for nobody (stale, muted, handled) are FYI
 * like the Needs me queue leaves them out (VM-2080). VM-1129: also by status (the VM-1015 order: open first, then
 * expired, resolved), type or title, newest first within each.
 */
import { inboxNeedsMe, recordedWithoutCard } from '@vibem/shared';
import type { InboxItem, InboxProjectRef, InboxTaskRef, InboxType } from '@vibem/shared';
import { statusRank } from '../../ui/sort.js';

/** Types that need the owner's answer (questions, decisions, approvals, owner checks, proposals, blocked, limits). */
export const NEEDS_ME_TYPES = [
  'question',
  'decision',
  'approval',
  'owner_task',
  'proposal',
  'blocked',
  'limit',
] as const satisfies readonly InboxType[];
/** Types the owner only needs to know about (agent decisions, health, nodes, updates, the digest, notices). */
export const FYI_TYPES = [
  'assumption',
  'health',
  'node',
  'update',
  'digest',
  'report',
  'notice',
] as const satisfies readonly InboxType[];

/**
 * What the Inbox's 'to answer' count holds (VM-2080, the owner question's default a): items waiting for an answer.
 * Needs me also lists health, node items and agent decisions (they wait for an OK); the Inbox shows them as FYI.
 */
export const TO_ANSWER_HINT =
  'Questions, approvals, proposals, blocked tasks, owner checks and limits waiting for your answer. Health, node ' +
  'items and agent decisions are FYI here; Needs me lists them too, since they wait for your OK.';

export type InboxShow = 'all' | 'needs' | 'fyi';
export type InboxSort = 'urgent' | 'oldest' | 'newest' | 'status' | 'type' | 'title';
export const INBOX_SORTS: Record<InboxSort, string> = {
  urgent: 'Most urgent first',
  oldest: 'Oldest first',
  newest: 'Newest first',
  status: 'By status',
  type: 'By type',
  title: 'By title',
};

/** Whether items of a type are FYI (the type chips of the Needs me / FYI views). */
export function isFyi(type: InboxType): boolean {
  return (FYI_TYPES as readonly string[]).includes(type);
}

type Splittable = Pick<InboxItem, 'type' | 'status'> &
  Partial<Pick<InboxItem, 'stale_reason' | 'muted_until' | 'handled_by'>>;

/**
 * Whether an item is FYI rather than waiting for the owner: its type, and (VM-2080) an open item that waits for
 * nobody — stale, muted or an owner check the controller is doing — as the Needs me queue leaves it out.
 */
export function itemIsFyi(item: Splittable, now = Date.now()): boolean {
  if (isFyi(item.type)) return true;
  return item.status === 'open' && !inboxNeedsMe(item, now);
}
export function matchesShow(item: Splittable, show: InboxShow): boolean {
  return show === 'all' || (show === 'fyi') === itemIsFyi(item);
}
/** Whether a type chip belongs to a view (switching views drops a chip of the other one). */
export function typeMatchesShow(type: InboxType, show: InboxShow): boolean {
  return show === 'all' || (show === 'fyi') === isFyi(type);
}
export function parseShow(v: string | null): InboxShow {
  return v === 'needs' || v === 'fyi' ? v : 'all';
}
export function parseSort(v: string | null): InboxSort {
  return v !== null && v !== 'urgent' && Object.hasOwn(INBOX_SORTS, v) ? (v as InboxSort) : 'urgent';
}
/** The type chips of a view: both sets in All (with a divider between), one set otherwise. */
export function typesOf(show: InboxShow): readonly InboxType[][] {
  if (show === 'needs') return [[...NEEDS_ME_TYPES]];
  if (show === 'fyi') return [[...FYI_TYPES]];
  return [[...NEEDS_ME_TYPES], [...FYI_TYPES]];
}

type Rankable = Pick<InboxItem, 'id' | 'type' | 'urgency' | 'blocking' | 'status' | 'auto_resolve_at' | 'created_at'> &
  Partial<Pick<InboxItem, 'title' | 'stale_reason' | 'muted_until' | 'handled_by'>>;

/** When an open item that needs the owner answers itself (agent decisions confirm themselves: not an auto-answer). */
export function autoAnswerAt(item: Pick<InboxItem, 'type' | 'status' | 'auto_resolve_at'>): string | null {
  return item.status === 'open' && !isFyi(item.type) ? item.auto_resolve_at : null;
}

/** Card order (`urgent`: urgent → blocking → soonest auto-answer → oldest; else by age). */
export function compareItems(sort: InboxSort): (a: Rankable, b: Rankable) => number {
  const age = (a: Rankable, b: Rankable) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
  if (sort === 'oldest') return age;
  if (sort === 'newest') return (a, b) => -age(a, b);
  if (sort === 'status') return (a, b) => statusRank(a.status) - statusRank(b.status) || -age(a, b);
  if (sort === 'type') return (a, b) => a.type.localeCompare(b.type) || -age(a, b);
  if (sort === 'title') {
    return (a, b) =>
      (a.title ?? '').localeCompare(b.title ?? '', undefined, { numeric: true, sensitivity: 'base' }) || -age(a, b);
  }
  return (a, b) => {
    const open = (i: Rankable) => i.status === 'open';
    const urgent = (i: Rankable) => open(i) && i.urgency === 'urgent';
    const blocking = (i: Rankable) => open(i) && i.blocking;
    const low = (i: Rankable) => i.urgency === 'low';
    const auto = (i: Rankable) => autoAnswerAt(i) ?? '￿';
    return (
      Number(urgent(b)) - Number(urgent(a)) ||
      Number(blocking(b)) - Number(blocking(a)) ||
      auto(a).localeCompare(auto(b)) ||
      Number(low(a)) - Number(low(b)) ||
      age(a, b)
    );
  };
}

export interface TaskGroup<T> {
  key: string;
  /** null = *Not tied to a task* (or *Not tied to a project* in Platform). */
  task: InboxTaskRef | null;
  /** Cards that need the owner first, then the FYI items; each part in the chosen order. */
  needs: T[];
  fyi: T[];
  /** The oldest item's time. */
  oldest: string;
}

export interface ProjectGroup<T> {
  key: string;
  /** null = Platform (global items). */
  projectId: string | null;
  project: InboxProjectRef | null;
  tasks: TaskGroup<T>[];
  /** Open items only (VM-2072): what still needs the owner, and open FYI. */
  needs: number;
  fyi: number;
  /** Items that are no longer open, by status (the Answered and Archive views count these, VM-2072). */
  answered: number;
  resolved: number;
  expired: number;
  /** Agent decisions that never were a card (VM-3122): stored as expired, not counted as such. */
  recorded: number;
  urgent: number;
  blocking: number;
  /** The soonest auto-answer of an open item that needs the owner, or null. */
  autoAt: string | null;
}

export const PLATFORM_KEY = 'platform';
export const projectKey = (projectId: string | null) => projectId ?? PLATFORM_KEY;
export const taskKey = (projectId: string | null, taskId: string | null) =>
  `${projectKey(projectId)}/${taskId ?? 'none'}`;

type Groupable = Rankable &
  Pick<InboxItem, 'project_id' | 'task_ids'> &
  Partial<Pick<InboxItem, 'project' | 'tasks' | 'answer'>>;

/** The task an item groups under: its first linked task that still exists. */
export function firstTask(item: Pick<InboxItem, 'task_ids'> & Partial<Pick<InboxItem, 'tasks'>>): InboxTaskRef | null {
  return item.tasks?.[0] ?? null;
}

/** Project → task groups in the chosen order; *Not tied to a task* last in each project and *Platform* last. */
export function groupInbox<T extends Groupable>(items: readonly T[], sort: InboxSort): ProjectGroup<T>[] {
  const cmp = compareItems(sort);
  const projects = new Map<string, ProjectGroup<T> & { byTask: Map<string, TaskGroup<T>> }>();
  for (const item of items) {
    const pk = projectKey(item.project_id);
    let p = projects.get(pk);
    if (!p) {
      p = {
        key: pk,
        projectId: item.project_id,
        project: item.project ?? null,
        tasks: [],
        byTask: new Map(),
        needs: 0,
        fyi: 0,
        answered: 0,
        resolved: 0,
        expired: 0,
        recorded: 0,
        urgent: 0,
        blocking: 0,
        autoAt: null,
      };
      projects.set(pk, p);
    }
    if (!p.project && item.project) p.project = item.project;
    const task = firstTask(item);
    const tk = taskKey(item.project_id, task?.id ?? null);
    let t = p.byTask.get(tk);
    if (!t) {
      t = { key: tk, task, needs: [], fyi: [], oldest: item.created_at };
      p.byTask.set(tk, t);
    }
    (itemIsFyi(item) ? t.fyi : t.needs).push(item);
    if (item.created_at < t.oldest) t.oldest = item.created_at;
    if (recordedWithoutCard(item)) p.recorded++;
    else if (item.status !== 'open') p[item.status]++;
    else if (itemIsFyi(item)) p.fyi++;
    else p.needs++;
    if (item.status === 'open' && item.urgency === 'urgent') p.urgent++;
    if (item.status === 'open' && item.blocking) p.blocking++;
    const at = autoAnswerAt(item);
    if (at && (!p.autoAt || at < p.autoAt)) p.autoAt = at;
  }
  const best = (t: TaskGroup<T>) => [...t.needs, ...t.fyi].sort(cmp)[0]!;
  const out: ProjectGroup<T>[] = [];
  for (const { byTask, ...p } of projects.values()) {
    const tasks = [...byTask.values()];
    for (const t of tasks) {
      t.needs.sort(cmp);
      t.fyi.sort(cmp);
    }
    tasks.sort((a, b) => Number(a.task === null) - Number(b.task === null) || cmp(best(a), best(b)));
    out.push({ ...p, tasks });
  }
  const bestOf = (p: ProjectGroup<T>) => p.tasks.map(best).sort(cmp)[0]!;
  return out.sort((a, b) => Number(a.projectId === null) - Number(b.projectId === null) || cmp(bestOf(a), bestOf(b)));
}

/** Counts of the header and the Segmented: items that need the owner, FYI, urgent (open). */
export function inboxCounts(items: readonly (Splittable & Pick<InboxItem, 'urgency'>)[]) {
  let needs = 0;
  let fyi = 0;
  let urgent = 0;
  for (const i of items) {
    if (itemIsFyi(i)) fyi++;
    else needs++;
    if (i.status === 'open' && i.urgency === 'urgent') urgent++;
  }
  return { needs, fyi, urgent, all: needs + fyi };
}

/** "38 min", "3 h 10 min", "1 d 20 h" until `iso` (0 min when past). */
export function inText(iso: string, now = Date.now()): string {
  const min = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** Closed groups the owner chose, kept per browser. */
export const COLLAPSED_STORAGE = 'vibem.inbox.collapsed';
export function loadCollapsed(storage: Pick<Storage, 'getItem'> | undefined): Set<string> {
  try {
    const raw = storage?.getItem(COLLAPSED_STORAGE);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

/**
 * What *OK all* does with an open FYI item: an agent decision is confirmed (option `ok`), a digest marked read
 * (option `read`), a health item acknowledged (Got it), anything else resolved. Null for closed items.
 */
export type FyiAck = { kind: 'answer'; option: string } | { kind: 'acknowledge' } | { kind: 'resolve' };
export function fyiAck(item: Pick<InboxItem, 'type' | 'status' | 'options'>): FyiAck | null {
  if (item.status !== 'open' || !isFyi(item.type)) return null;
  const has = (k: string) => item.options.some((o) => o.key === k);
  // Agent decisions are confirmed, notices (VM-882) read: both with `ok`.
  if ((item.type === 'assumption' || item.type === 'notice') && has('ok')) return { kind: 'answer', option: 'ok' };
  if ((item.type === 'digest' || item.type === 'report') && has('read')) return { kind: 'answer', option: 'read' };
  if (item.type === 'health') return { kind: 'acknowledge' };
  return { kind: 'resolve' };
}
