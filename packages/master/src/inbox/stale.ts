/**
 * Stale inbox items (task VM-934, design VM-928): an open item nobody needs any more.
 *
 * - every linked task is done or cancelled ("VM-12 is done");
 * - no linked task, and the run that asked ended (dev/test/merge/side runs; not a controller or chat that went idle)
 *   — "the run that asked ended"; a controller request (Done / Declined) stays: the controller still acts on it;
 *   an approval whose gate has a hook stays too: approving it still calls the hook (VM-1807, task 314);
 * - a question or decision that repeats one already answered in the same project ("answered in <id>"); not one the
 *   master asks itself (a runbook that asks first, a pause point, a changed host key, config sync) nor a controller
 *   request: each asks about its own occasion and waits for its own answer (VM-2487).
 *
 * The question of a pause point also outlives its tasks: they are done by design, the project is still paused.
 *
 * System items (health, node, limit, update, digest) have their own lifecycles and are never stale. The inbox sweep
 * marks items (`stale_reason`, `stale_at`) and clears the mark when the reason goes away (a task reopened); with
 * `inbox.stale: auto` it resolves them with a note after `inbox.stale_resolve_minutes`.
 */
import type { InboxItem, Run, Task } from '@vibem/shared';
import { pauseItemKey } from '../projects/pause-points.js';
import { isDuplicateNotice } from '../tasks/duplicate-notice.js';

/** Item types that can go stale (raised by agents and owner flows, not by system checks). */
export const STALE_TYPES = new Set<InboxItem['type']>([
  'question',
  'decision',
  'approval',
  'blocked',
  'owner_task',
  'proposal',
  'assumption',
]);
const CLOSED_TASK = new Set<Task['status']>(['done', 'cancelled']);
/** Run statuses after which a run no longer waits for anything (`idle` sessions resume, so they are not here). */
export const ENDED_RUN = new Set<Run['status']>(['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited']);
/** Option keys of a controller request (VM-244): the controller, not the run, acts on its answer. */
const REQUEST_KEYS = ['done', 'declined'];

export interface StaleLookups {
  task: (id: string) => Pick<Task, 'key' | 'status'> | undefined;
  run: (id: string) => Pick<Run, 'status'> | undefined;
  /** An answered (or auto-resolved) item of the project with the same type and title, other than this one. */
  answeredTwin: (item: InboxItem) => Pick<InboxItem, 'id'> | undefined;
  /** Whether the approval's gate has a hook (`gate_hooks.<gate>` of its project); absent: none has. */
  gateHook?: (item: InboxItem) => boolean;
}

const isRequest = (item: InboxItem) =>
  item.options.length === REQUEST_KEYS.length && item.options.every((o, i) => o.key === REQUEST_KEYS[i]);

/** Filed by the master itself: a schedule, a runbook's trigger or a check of its own, which acts on the answer. */
const isOwnQuestion = (item: InboxItem) => item.created_by === 'system' || /^(schedule|runbook):/.test(item.created_by);

/** Why the open item is stale, or null (pure apart from the lookups). */
export function staleReason(item: InboxItem, look: StaleLookups): string | null {
  if (item.status !== 'open' || !STALE_TYPES.has(item.type)) return null;
  // A duplicate notice (VM-885) is about a cancelled task by design.
  if (isDuplicateNotice(item)) return null;
  // Resuming the project any other way resolves it (PausePoints), nothing else makes it unneeded.
  if (item.project_id && item.dedup_key === pauseItemKey(item.project_id)) return null;
  const tasks = item.task_ids.map((id) => look.task(id)).filter((t) => t !== undefined);
  if (tasks.length > 0) {
    if (!tasks.every((t) => CLOSED_TASK.has(t.status))) return null;
    if (tasks.length === 1) return `${tasks[0]!.key} is ${tasks[0]!.status === 'done' ? 'done' : 'cancelled'}`;
    const keys = tasks.map((t) => t.key).join(', ');
    return tasks.every((t) => t.status === 'done') ? `${keys} are done` : `${keys} are done or cancelled`;
  }
  const hooked = item.type === 'approval' && item.gate !== null && !!look.gateHook?.(item);
  // An owner task a run created (VM-3161) is for a person to do, whether the run still lives or not.
  const waits = item.run_id && item.type !== 'owner_task' && !isRequest(item) && !hooked;
  if (waits && item.run_id && item.task_ids.length === 0) {
    const run = look.run(item.run_id);
    if (run && ENDED_RUN.has(run.status)) return 'the run that asked ended without the answer';
  }
  if ((item.type === 'question' || item.type === 'decision') && !isOwnQuestion(item) && !isRequest(item)) {
    const twin = look.answeredTwin(item);
    if (twin) return `the same question was answered in ${twin.id}`;
  }
  return null;
}

/** A title as compared for twins: case, spacing and trailing punctuation do not matter. */
export const twinTitle = (title: string) =>
  title
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\s?.!:]+$/, '')
    .trim();
