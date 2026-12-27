/**
 * Several tasks at once on Board › List (VM-2825): the selection's rules, what a step does to each selected task (sent,
 * already so, refused), sending it through `POST /tasks/bulk` and how a finished step is undone. No React here.
 */
import { type BoardTask } from './boardData.js';
import {
  TASK_BULK_MAX,
  type LaneView,
  type Task,
  type TaskAction,
  type TaskBulkOp,
  type TaskStatus,
} from '@vibem/shared';
import { api as defaultApi, errorMessage } from '../../lib/api.js';
import { plural } from '../../ui/format.js';
import { ACTION_FROM, moveFor, moveTargets, STATUS_LABEL, STATUS_ORDER, type BoardClient } from './model.js';

// ── Selection ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The ids from the last ticked row to this one in the order shown; only this one without a last one on screen. */
export function rangeIds(shown: readonly string[], anchor: string | null, id: string): string[] {
  const a = anchor === null ? -1 : shown.indexOf(anchor);
  const b = shown.indexOf(id);
  if (a < 0 || b < 0) return [id];
  return shown.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** The selected ids that are still shown, and how many are not. */
export function stillShown(selected: ReadonlySet<string>, shown: readonly string[]) {
  const visible = new Set(shown);
  const kept = new Set([...selected].filter((id) => visible.has(id)));
  return { kept, hidden: selected.size - kept.size };
}

export function hiddenText(n: number): string {
  return `${plural(n, 'task')} left the selection: no longer shown in the list.`;
}

// ── Steps ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export type BulkStep =
  | { kind: 'status'; to: TaskStatus }
  | { kind: 'priority'; priority: number }
  | { kind: 'milestone'; id: string | null; name: string }
  | { kind: 'label'; add: boolean; label: string }
  | { kind: 'lane'; lane: LaneView | null }
  | { kind: 'cancel' }
  | { kind: 'delete' };

/** What the step did, before "3 changed": "Priority P0". */
export function stepTitle(s: BulkStep): string {
  switch (s.kind) {
    case 'status':
      return `Status ${STATUS_LABEL[s.to]}`;
    case 'priority':
      return `Priority P${s.priority}`;
    case 'milestone':
      return s.id ? `Milestone ${s.name}` : 'No milestone';
    case 'label':
      return `${s.add ? 'Add' : 'Remove'} label ${s.label}`;
    case 'lane':
      return s.lane ? `Lane ${s.lane.key}` : 'No lane';
    case 'cancel':
      return 'Cancel tasks';
    case 'delete':
      return 'Delete tasks';
  }
}

export interface Refusal {
  id: string;
  key: string;
  reason: string;
}

/** One task's part of a step: its operations in order (an undo may need two). */
export interface Unit {
  task: BoardTask;
  ops: TaskBulkOp[];
}

export interface Plan {
  units: Unit[];
  /** Tasks that are already what the step makes them: nothing is sent. */
  same: BoardTask[];
  refused: Refusal[];
}

const refuse = (t: BoardTask, reason: string): Refusal => ({ id: t.id, key: t.key, reason });

/**
 * The selected tasks linked to another selected one (dependency, parent, filed for): deleting or closing one of them
 * writes the other too, so its version changes within the same step.
 */
export function linkedIds(tasks: readonly BoardTask[]): ReadonlySet<string> {
  const selected = new Set(tasks.map((t) => t.id));
  const out = new Set<string>();
  for (const t of tasks) {
    for (const id of [...(t.depends_on ?? []), t.parent_id, t.for_task_id]) {
      if (id && selected.has(id)) out.add(t.id).add(id);
    }
  }
  return out;
}

/**
 * What a step sends per task. Operations name the version the board shows (If-Match, SPEC §17.1), except where the
 * step itself changes it ({@link linkedIds}).
 */
export function planStep(step: Exclude<BulkStep, { kind: 'lane' }>, tasks: readonly BoardTask[]): Plan {
  const plan: Plan = { units: [], same: [], refused: [] };
  const linked = step.kind === 'delete' || step.kind === 'cancel' || step.kind === 'status' ? linkedIds(tasks) : null;
  for (const t of tasks) {
    const base = { id: t.id, ...(linked?.has(t.id) ? {} : { expected_version: t.version }) };
    const patch = (p: Extract<TaskBulkOp, { op: 'update' }>['patch'] | null) =>
      p ? plan.units.push({ task: t, ops: [{ op: 'update', ...base, patch: p }] }) : plan.same.push(t);
    switch (step.kind) {
      case 'priority':
        patch(t.priority === step.priority ? null : { priority: step.priority });
        break;
      case 'milestone':
        patch(t.milestone_id === step.id ? null : { milestone_id: step.id });
        break;
      case 'label':
        patch(
          t.labels.includes(step.label) === step.add
            ? null
            : { labels: step.add ? [...t.labels, step.label] : t.labels.filter((l) => l !== step.label) },
        );
        break;
      case 'delete':
        plan.units.push({ task: t, ops: [{ op: 'delete', ...base }] });
        break;
      case 'cancel':
      case 'status': {
        const to = step.kind === 'cancel' ? 'cancelled' : step.to;
        const move = moveFor(t, to);
        if (t.status === to) plan.same.push(t);
        else if (move.ok) plan.units.push({ task: t, ops: [{ op: 'action', ...base, action: move.action }] });
        else plan.refused.push(refuse(t, move.reason));
      }
    }
  }
  return plan;
}

/**
 * The Status menu: what at least one selected task can move to, with how many can. Blocked is left out (each needs its
 * own note and opens an inbox item), Cancelled has its own button with a question.
 */
export function statusChoices(tasks: readonly BoardTask[]): { status: TaskStatus; count: number }[] {
  const counts = new Map<TaskStatus, number>();
  for (const t of tasks) for (const s of moveTargets(t)) counts.set(s, (counts.get(s) ?? 0) + 1);
  return STATUS_ORDER.filter((s) => s !== 'blocked' && s !== 'cancelled' && counts.has(s)).map((status) => ({
    status,
    count: counts.get(status)!,
  }));
}

/** The labels the selected tasks carry, with how many carry each. */
export function labelCounts(tasks: readonly BoardTask[]): { label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const t of tasks) for (const l of new Set(t.labels)) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => a.label.localeCompare(b.label));
}

// ── Sending ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** A task a step changed: as it was and as the master answered it (null: deleted, or in another lane). */
export interface Changed {
  before: BoardTask;
  after: Task | null;
}

export interface Outcome {
  title: string;
  /** What happened to the changed tasks, when not just "changed". */
  verb?: string;
  changed: Changed[];
  same: number;
  refused: Refusal[];
  /** The way back; null when nothing changed or nothing records it (deleted tasks, lanes). */
  undo: { units: Unit[]; /** Changed tasks an undo leaves as they are. */ left: number } | null;
}

const opError = (e: { code: string; message: string } | undefined) =>
  e?.code === 'version_conflict'
    ? 'It changed meanwhile: look at it and try again.'
    : errorMessage(new Error(e?.message ?? 'the master gave no answer for it'));

/** Sends the units in requests of at most `max` operations, a task's own operations together. */
export async function sendUnits(
  units: readonly Unit[],
  client: BoardClient = defaultApi,
  max = TASK_BULK_MAX,
): Promise<{ changed: Changed[]; refused: Refusal[] }> {
  const chunks: Unit[][] = [];
  let size = 0;
  for (const u of units) {
    if (!chunks.length || size + u.ops.length > max) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(u);
    size += u.ops.length;
  }
  const changed: Changed[] = [];
  const refused: Refusal[] = [];
  for (const chunk of chunks) {
    let results: {
      index: number;
      ok: boolean;
      task?: Task | undefined;
      error?: { code: string; message: string } | undefined;
    }[];
    try {
      results = (await client.ops.bulkTasks({ body: { ops: chunk.flatMap((u) => u.ops) } })).results;
    } catch (err) {
      // The request itself failed (rights, network): its tasks stay selected with the reason, like refused ones.
      for (const u of chunk) refused.push(refuse(u.task, errorMessage(err)));
      continue;
    }
    const byIndex = new Map(results.map((r) => [r.index, r]));
    let at = 0;
    for (const u of chunk) {
      const mine = u.ops.map(() => byIndex.get(at++));
      const bad = mine.find((r) => !r?.ok);
      if (mine.some((r) => !r?.ok)) refused.push(refuse(u.task, opError(bad?.error)));
      else changed.push({ before: u.task, after: mine.at(-1)?.task ?? null });
    }
  }
  return { changed, refused };
}

/** The actions that bring a task back to a status; null for one only a run or an inbox item gives (SPEC §17.18). */
export function statusBack(from: TaskStatus, to: TaskStatus): TaskAction[] | null {
  if (from === to) return [];
  const one = (a: TaskAction) => (ACTION_FROM[a].includes(from) ? [a] : null);
  switch (to) {
    case 'ready':
      return one('reopen');
    case 'backlog':
      return from === 'ready' ? ['unready'] : one('reopen') && ['reopen', 'unready'];
    case 'done':
      return one('done');
    case 'cancelled':
      return one('cancel');
    default:
      return null;
  }
}

/** The operations that undo a step, last task first; each only while nobody changed the task since. */
export function undoPlan(step: BulkStep, changed: readonly Changed[]): Outcome['undo'] {
  if (step.kind === 'delete' || step.kind === 'lane') return null;
  const units: Unit[] = [];
  for (const { before, after } of [...changed].reverse()) {
    if (!after) continue;
    const base = { id: after.id, expected_version: after.version };
    if (step.kind === 'status' || step.kind === 'cancel') {
      const actions = statusBack(after.status, before.status);
      if (!actions?.length) continue;
      units.push({
        task: after,
        // The first one checks the version; the second follows it in the same transaction.
        ops: actions.map((action, i) => ({ op: 'action', action, ...(i ? { id: after.id } : base) })),
      });
      continue;
    }
    const patch =
      step.kind === 'priority'
        ? { priority: before.priority }
        : step.kind === 'milestone'
          ? { milestone_id: before.milestone_id }
          : { labels: before.labels };
    units.push({ task: after, ops: [{ op: 'update', ...base, patch }] });
  }
  return units.length ? { units, left: changed.length - units.length } : null;
}

export async function runStep(
  step: Exclude<BulkStep, { kind: 'lane' }>,
  tasks: readonly BoardTask[],
  client: BoardClient = defaultApi,
): Promise<Outcome> {
  const plan = planStep(step, tasks);
  const sent = await sendUnits(plan.units, client);
  return {
    title: stepTitle(step),
    ...(step.kind === 'delete' ? { verb: 'deleted' } : step.kind === 'cancel' ? { verb: 'cancelled' } : {}),
    changed: sent.changed,
    same: plan.same.length,
    refused: [...plan.refused, ...sent.refused],
    undo: undoPlan(step, sent.changed),
  };
}

export async function runUndo(
  title: string,
  undo: NonNullable<Outcome['undo']>,
  client: BoardClient = defaultApi,
): Promise<Outcome> {
  const sent = await sendUnits(undo.units, client);
  return { title: `Undo: ${title}`, verb: 'set back', ...sent, same: 0, undo: null };
}

// ── Lanes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const FINISHED: readonly TaskStatus[] = ['done', 'cancelled'];

export interface LanePlan {
  /** Lanes the tasks leave first: a task is in one open lane at most. */
  leave: { lane: LaneView; tasks: BoardTask[] }[];
  /** Tasks that join the target in this order (all leaving ones, and those of the main stream). */
  join: BoardTask[];
  same: BoardTask[];
  refused: Refusal[];
}

/** Moves to a lane, or (null) out of every lane. Only tasks on a lane's own list can leave it. */
export function planLane(target: LaneView | null, tasks: readonly BoardTask[], lanes: readonly LaneView[]): LanePlan {
  const laneOf = new Map(lanes.flatMap((l) => l.tasks.map((t) => [t.id, l] as const)));
  const plan: LanePlan = { leave: [], join: [], same: [], refused: [] };
  for (const t of tasks) {
    const from = laneOf.get(t.id) ?? null;
    if (from?.id === target?.id) plan.same.push(t);
    else if (target && FINISHED.includes(t.status))
      plan.refused.push(refuse(t, `A ${STATUS_LABEL[t.status].toLowerCase()} task cannot join a lane.`));
    else if (from && !from.task_ids.includes(t.id))
      plan.refused.push(refuse(t, `It is in lane ${from.key} through its parent or the lane's filter.`));
    else {
      plan.join.push(t);
      if (from) {
        const leave = plan.leave.find((l) => l.lane.id === from.id);
        if (leave) leave.tasks.push(t);
        else plan.leave.push({ lane: from, tasks: [t] });
      }
    }
  }
  return plan;
}

/**
 * Lanes have no bulk operation: each lane the tasks leave is changed once, then the target. When the target refuses
 * them, the lanes they left get their lists back, so no task ends up in no lane.
 */
export async function runLane(
  projectId: string,
  target: LaneView | null,
  tasks: readonly BoardTask[],
  lanes: readonly LaneView[],
  client: BoardClient = defaultApi,
): Promise<Outcome> {
  const plan = planLane(target, tasks, lanes);
  const refused = [...plan.refused];
  const params = (l: LaneView) => ({ id: projectId, lane: l.key });
  const left: { lane: LaneView; saved: LaneView }[] = [];
  const failed = new Set<string>();
  for (const { lane, tasks: out } of plan.leave) {
    try {
      const saved = (await client.ops.updateLane(
        { params: params(lane), body: { remove_tasks: out.map((t) => t.key) } },
        { ifVersion: lane.version },
      )) as LaneView;
      left.push({ lane, saved });
    } catch (err) {
      for (const t of out) {
        failed.add(t.id);
        refused.push(refuse(t, `Lane ${lane.key}: ${errorMessage(err)}`));
      }
    }
  }
  let join = plan.join.filter((t) => !failed.has(t.id));
  if (target && join.length) {
    try {
      const saved = (await client.ops.updateLane(
        { params: params(target), body: { add_tasks: { tasks: join.map((t) => t.key) } } },
        { ifVersion: target.version },
      )) as LaneView;
      const skipped = new Map((saved.skipped ?? []).map((s) => [s.task, s.status]));
      for (const t of join) {
        const status = skipped.get(t.key);
        if (status) refused.push(refuse(t, `A ${status} task cannot join a lane.`));
      }
      join = join.filter((t) => !skipped.has(t.key));
    } catch (err) {
      const lost: string[] = [];
      for (const { lane, saved } of left) {
        try {
          await client.ops.updateLane(
            { params: params(lane), body: { tasks: lane.task_ids } },
            { ifVersion: saved.version },
          );
        } catch {
          lost.push(lane.key);
        }
      }
      const note = lost.length ? ` Not put back in lane ${lost.join(', ')}: add them there again.` : '';
      for (const t of join) refused.push(refuse(t, `Lane ${target.key}: ${errorMessage(err)}${note}`));
      join = [];
    }
  }
  return {
    title: stepTitle({ kind: 'lane', lane: target }),
    changed: join.map((before) => ({ before, after: null })),
    same: plan.same.length,
    refused,
    undo: null,
  };
}

// ── Words ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** "Priority P0: 3 changed, 1 already so, 2 refused." */
export function outcomeText(o: Pick<Outcome, 'title' | 'verb' | 'changed' | 'same' | 'refused'>): string {
  const parts = [
    `${o.changed.length} ${o.verb ?? 'changed'}`,
    ...(o.same ? [`${o.same} already so`] : []),
    ...(o.refused.length ? [`${o.refused.length} refused`] : []),
  ];
  return `${o.title}: ${parts.join(', ')}.`;
}

/** The refused tasks under their reason, so a hundred tasks refused for one reason are one line. */
export function refusalGroups(refused: readonly Refusal[]): { reason: string; keys: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const r of refused) groups.set(r.reason, [...(groups.get(r.reason) ?? []), r.key]);
  return [...groups].map(([reason, keys]) => ({ reason, keys }));
}

/** Why the caller may not change tasks here; null for the owner and a project's controller (`POST /tasks/bulk`). */
export function bulkRefusal(scope: string | null | undefined): string | null {
  if (!scope || scope === 'owner' || scope.startsWith('controller')) return null;
  return 'Only the owner or the project controller may change tasks.';
}
