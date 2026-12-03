/**
 * Stuck-in-review watchdog (task VM-138, VM-113 item 3): a task that waits in `review` longer than
 * `review.stale_after_hours` (default 6), or that {@link STUCK_TEST_RUNS} test runs looked at without verifying or
 * rejecting it, raises one low-urgency inbox item "Stuck in review" with its last handoff — code, no LLM. One item per
 * review episode (`dedup_key` `review-stuck:<task>:<seq of the move to review>`), so a restart never duplicates it;
 * when the task leaves review the open item is resolved. Parents with open subtasks are skipped (task VM-247).
 */
import {
  resolveConfig,
  type ConfigOverrides,
  type InboxItem,
  type JsonObject,
  type Project,
  type Task,
} from '@vibem/shared';
import { TERMINAL_RUN_STATUSES } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { durationText } from '../inbox/health.js';
import { awaitingDesignReview } from './design-review.js';

/** Test runs that ended while the task stayed in review. */
export const STUCK_TEST_RUNS = 2;
const KEY = 'review-stuck:';

export interface ReviewWatchdogDeps {
  repos: Pick<Repositories, 'projects' | 'tasks' | 'runs' | 'events' | 'inbox' | 'config'>;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
}

/** When the task's current review episode began: its latest move to `review` (else its last update). */
export function reviewEntry(repos: ReviewWatchdogDeps['repos'], task: Task): { since: string; seq: number | null } {
  const moved = repos.events
    .list({ project_id: task.project_id, task_id: task.id, type: 'task.updated', limit: 200 })
    .find((e) => (e.data as { to?: unknown }).to === 'review' && (e.data as { from?: unknown }).from !== 'review');
  return moved ? { since: moved.ts, seq: moved.seq } : { since: task.updated_at, seq: null };
}

/**
 * Test runs that touched the task in this episode and ended without verifying or rejecting it: they held it
 * (`task_ids`) or acted on it (an event by `run:<id>`), and the task is still in review.
 */
export function stuckTestRuns(repos: ReviewWatchdogDeps['repos'], task: Task, since: string): string[] {
  const actors = new Set(
    repos.events
      .list({ project_id: task.project_id, task_id: task.id, since, limit: 500 })
      .map((e) => (e.actor.startsWith('run:') ? e.actor.slice(4) : null))
      .filter((id): id is string => Boolean(id)),
  );
  return repos.runs
    .list({ project_id: task.project_id, mode: 'test', since })
    .filter((r) => TERMINAL_RUN_STATUSES.has(r.status) && (r.task_ids.includes(task.id) || actors.has(r.id)))
    .map((r) => r.id);
}

export class ReviewWatchdog {
  constructor(private readonly deps: ReviewWatchdogDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private review(project: Project): { hours: number | null; completeParentOn: 'done' | 'review' } {
    try {
      const { review } = resolveConfig({
        global: (this.deps.repos.config.get()?.data ?? {}) as ConfigOverrides,
        project: project.config_overrides as ConfigOverrides,
      }).config;
      return { hours: review.stale_after_hours, completeParentOn: review.complete_parent_on };
    } catch {
      return { hours: 6, completeParentOn: 'done' };
    }
  }

  /**
   * A parent with open subtasks (task VM-247) is a container: no test run can verify it (409 `open_subtasks`) and it
   * completes on its own, so it is never "stuck" — same rule as the task service's `openSubtasks`.
   */
  private hasOpenSubtasks(task: Task, completeParentOn: 'done' | 'review'): boolean {
    const settled: readonly string[] =
      completeParentOn === 'review' ? ['done', 'cancelled', 'review', 'verified'] : ['done', 'cancelled'];
    return this.deps.repos.tasks.children(task.id).some((c) => !settled.includes(c.status));
  }

  /** One pass over every project: raises items for stuck tasks, resolves those of tasks that left review. */
  sweep(): { raised: InboxItem[]; resolved: InboxItem[] } {
    const raised: InboxItem[] = [];
    const resolved: InboxItem[] = [];
    const { repos } = this.deps;
    for (const project of repos.projects.list()) {
      const items = repos.inbox
        .list({ project_id: project.id, type: 'health' })
        .filter((i) => i.dedup_key?.startsWith(KEY));
      const { hours, completeParentOn } = this.review(project);
      // Tasks that left review (or became a parent with open subtasks): their open item is done with.
      for (const item of items) {
        if (item.status !== 'open') continue;
        const task = item.task_ids[0] ? repos.tasks.get(item.task_ids[0]) : undefined;
        const container = task?.status === 'review' && this.hasOpenSubtasks(task, completeParentOn);
        if (task?.status === 'review' && !container) continue;
        const r = this.resolve(
          item,
          !task
            ? 'the task is gone'
            : container
              ? `${task.key} waits for its open subtasks`
              : `${task.key} is ${task.status} now`,
        );
        if (r) resolved.push(r);
      }
      if (hours === null || project.status === 'archived' || project.status === 'deleted') continue;
      // A design waiting for its review item (VM-218) already has the reviewer's item: no stuck-review item.
      const designs = awaitingDesignReview(repos, project.id);
      for (const task of repos.tasks.list(project.id, { status: 'review' })) {
        if (this.hasOpenSubtasks(task, completeParentOn) || designs.has(task.id)) continue;
        const entry = reviewEntry(repos, task);
        const key = `${KEY}${task.id}:${entry.seq ?? 'legacy'}`;
        if (items.some((i) => i.dedup_key === key)) continue; // once per task and episode
        const waited = this.now() - Date.parse(entry.since);
        const tests = stuckTestRuns(repos, task, entry.since);
        const late = waited >= hours * 3_600_000;
        if (!late && tests.length < STUCK_TEST_RUNS) continue;
        raised.push(this.raise(project, task, key, waited, tests, late));
      }
    }
    return { raised, resolved };
  }

  private raise(project: Project, task: Task, key: string, waited: number, tests: string[], late: boolean): InboxItem {
    const why = [
      late ? `in review for ${durationText(waited)}` : null,
      tests.length
        ? `${tests.length} test run${tests.length === 1 ? '' : 's'} looked at it without verify or reject`
        : null,
    ]
      .filter(Boolean)
      .join('; ');
    const context = [
      `${task.key} "${task.title}" is stuck in review: ${why}.`,
      tests.length ? `Test runs: ${tests.join(', ')}.` : null,
      'Check it yourself (verify or reject on the board), answer what it waits for, or ask the controller.',
      `Last handoff:\n${task.handoff?.trim() || '(none)'}`,
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 65_536);
    const item = this.deps.repos.inbox.create({
      project_id: project.id,
      type: 'health',
      title: `Stuck in review: ${task.key} ${task.title}`.slice(0, 200),
      context,
      urgency: 'low',
      task_ids: [task.id],
      dedup_key: key,
      created_by: 'system',
    });
    this.deps.events?.publish({
      type: 'inbox.created',
      project_id: project.id,
      actor: 'system',
      task_id: task.id,
      summary: item.title,
      data: item as unknown as JsonObject,
    });
    return item;
  }

  private resolve(item: InboxItem, note: string): InboxItem | undefined {
    const r = this.deps.repos.inbox.update(item.id, {
      status: 'resolved',
      context: `${item.context}\n\nResolved: ${note}.`.slice(0, 65_536),
    });
    if (r) {
      this.deps.events?.publish({
        type: 'inbox.resolved',
        project_id: item.project_id ?? undefined,
        actor: 'system',
        summary: `${item.title} (${note})`,
        data: r as unknown as JsonObject,
      });
    }
    return r;
  }
}
