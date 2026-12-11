/**
 * Stale memory (VM-1595, SPEC §4.10): an entry whose subject is over drops out of run prompts and relevant memory but
 * stays listed (`include_stale`) and searchable. VibeMachine marks an entry stale when
 * - its expiry passed: `until` (a time) or `until_task_id` (that task is done or cancelled), any kind;
 * - it is a decision about a lane (`lane_id`) and the lane closed;
 * - it is a decision linked to tasks (`task_ids`), not to an open lane, and every one of them is done, cancelled or gone.
 * Never: the project state, run summaries, superseded entries (already out) and entries with `keep` (the owner or a
 * controller made it current again, or it was written as durable).
 */
import type { Memory } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';

const FINISHED = new Set(['done', 'cancelled']);

export interface StaleSweepDeps {
  repos: Pick<Repositories, 'memory' | 'tasks' | 'lanes'>;
  events?: EventBus;
  now: () => number;
}

type TaskLookup = (id: string) => { key: string; status: string } | undefined;
type LaneLookup = (id: string) => { key: string; status: string } | undefined;

/** Why the entry is stale now, or null while it is current (or exempt). */
export function staleReason(m: Memory, task: TaskLookup, lane: LaneLookup, now: number): string | null {
  if (m.keep || m.superseded_by !== null || m.stale_at !== null) return null;
  if (m.kind === 'state' || m.kind === 'run_summary') return null;
  if (m.until !== null && Date.parse(m.until) <= now) return `expired ${m.until}`;
  if (m.until_task_id !== null) {
    const t = task(m.until_task_id);
    if (!t) return 'its expiry task was deleted';
    if (FINISHED.has(t.status)) return `expiry task ${t.key} ${t.status}`;
  }
  if (m.kind !== 'decision') return null;
  const l = m.lane_id !== null ? lane(m.lane_id) : undefined;
  if (m.lane_id !== null && (!l || l.status !== 'open')) return `lane ${l?.key ?? '(deleted)'} closed`;
  if (l) return null; // an open lane keeps it current
  if (m.task_ids.length === 0) return null;
  const linked = m.task_ids.map((id) => task(id));
  if (!linked.every((t) => !t || FINISHED.has(t.status))) return null;
  const keys = linked.filter((t) => t !== undefined).map((t) => `${t.key} ${t.status}`);
  return keys.length > 0 ? `linked tasks finished: ${keys.slice(0, 5).join(', ')}` : 'its linked tasks were deleted';
}

/**
 * Marks the project's entries that went stale; returns them (their events are `memory.updated` with the fields
 * `stale_at`, `stale_reason`). Cheap: one list of the project's current entries and lookups by id.
 */
export function sweepStaleMemory(deps: StaleSweepDeps, projectId: string, actor = 'system'): Memory[] {
  const { repos } = deps;
  const now = deps.now();
  const tasks = new Map<string, { key: string; status: string } | undefined>();
  const task: TaskLookup = (id) => {
    if (!tasks.has(id)) tasks.set(id, repos.tasks.get(id));
    return tasks.get(id);
  };
  const lanes = new Map<string, { key: string; status: string } | undefined>();
  const lane: LaneLookup = (id) => {
    if (!lanes.has(id)) lanes.set(id, repos.lanes.get(id));
    return lanes.get(id);
  };
  const changed: Memory[] = [];
  const at = new Date(now).toISOString();
  const mark = () => {
    for (const m of repos.memory.list(projectId, { current_only: true })) {
      const reason = staleReason(m, task, lane, now);
      if (reason === null) continue;
      const updated = repos.memory.update(m.id, { stale_at: at, stale_reason: reason }) ?? m;
      changed.push(updated);
      deps.events?.publish({
        type: 'memory.updated',
        project_id: projectId,
        actor,
        summary: `${updated.kind.replace(/_/g, ' ')} went stale: ${updated.title} (${reason})`,
        data: { memory: updated, fields: ['stale_at', 'stale_reason'] } as never,
      });
    }
  };
  if (deps.events) deps.events.atomic(mark);
  else mark();
  return changed;
}

/** Data migration id of {@link migrateLaneDecisions}. */
export const LANE_DECISIONS_MIGRATION_ID = 'VM-1595-lane-decisions';

/** Titles of the decisions lanes wrote when they opened (and the controllers' "Lanes round" notes). */
const LANE_DECISION_TITLE = /^(Lane [A-Z]{1,3} opened:|Lanes round\b)/;

/**
 * VM-1595: lane decisions leave current memory. The entry a lane recorded at opening is linked to its lane (so it goes
 * stale when the lane closes, at once for closed lanes); unlinked lane decisions ("Lane X opened: …", "Lanes round …"
 * tagged `lane`) go stale. Then every project is swept, so decisions of finished tasks go stale too. Nothing is
 * deleted: the entries stay searchable and the justification stays on the lane and in its events. Idempotent.
 */
export function migrateLaneDecisions(
  repos: Pick<Repositories, 'memory' | 'tasks' | 'lanes' | 'projects'>,
  now: () => number = Date.now,
): { linked: number; stale: number } {
  let linked = 0;
  let stale = 0;
  const at = new Date(now()).toISOString();
  for (const project of repos.projects.list()) {
    for (const lane of repos.lanes.list(project.id)) {
      if (!lane.decision_id) continue;
      const m = repos.memory.get(lane.decision_id);
      if (m && m.project_id === project.id && m.lane_id === null) {
        repos.memory.update(m.id, { lane_id: lane.id });
        linked++;
      }
    }
    for (const m of repos.memory.list(project.id, { kind: 'decision', current_only: true })) {
      if (m.lane_id !== null || m.keep || !m.tags.includes('lane') || !LANE_DECISION_TITLE.test(m.title)) continue;
      repos.memory.update(m.id, { stale_at: at, stale_reason: 'lane decision: kept in the lane history (VM-1595)' });
      stale++;
    }
    stale += sweepStaleMemory({ repos, now }, project.id).length;
  }
  return { linked, stale };
}
