/**
 * Retrospectives (task VM-15, SPEC §6.10): every `retrospective.every_tasks` tasks that reached `done`, the master
 * files one research task that looks back at the period and turns recurring failures into proposals.
 *
 * - Trigger: a `task.updated` event to `done`. The period starts when the previous retrospective task was created (the
 *   first one: the project's first task); tasks done in it are counted, the retrospective tasks themselves are not.
 *   One retrospective per project is open at a time: while one is not done or cancelled, nothing new is filed (its
 *   done tasks count for the next period).
 * - What the task says: built by code from stored state, no provider usage — the period's done tasks, test-run
 *   rejections with their notes, tasks that needed more than one attempt, failed/lost/limited work runs with their
 *   reasons and the bugs test runs filed. The research run finds recurring causes and files proposals: tasks labelled
 *   {@link RETRO_PROPOSAL_LABEL}, prompt/rule/setting changes as controller requests; it never edits them itself.
 */
import type { EventEnvelope, Run, Task } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { projectConfigOf } from '../runs/side-modes.js';
import type { TaskActor, TaskService } from './service.js';

export const RETRO_LABEL = 'retrospective';
export const RETRO_PROPOSAL_LABEL = 'retro-proposal';
const SYSTEM: TaskActor = { kind: 'controller', actor: 'system' };
const CLOSED = new Set(['done', 'cancelled']);
const WORK_MODES = new Set(['dev', 'test', 'merge', 'research', 'design']);
const FAILED_RUNS = new Set(['failed', 'lost', 'limited']);
/** Lines listed per section before "… and N more". */
const LIST_MAX = 25;
const NOTE_MAX = 240;
/** Description limit of a task (TaskCreate) with room to spare. */
const DESCRIPTION_MAX = 19_000;

export interface RetrospectiveDeps {
  repos: Pick<Repositories, 'tasks' | 'runs' | 'events' | 'config' | 'projects'>;
  tasks: Pick<TaskService, 'create'>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

const isRetro = (t: Task) => t.labels.includes(RETRO_LABEL);
const oneLine = (text: string, max = NOTE_MAX) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function list<T>(items: T[], line: (item: T) => string): string[] {
  const out = items.slice(0, LIST_MAX).map((i) => `- ${line(i)}`);
  if (items.length > LIST_MAX) out.push(`- … and ${items.length - LIST_MAX} more`);
  return out;
}

export class RetrospectiveService {
  constructor(private readonly deps: RetrospectiveDeps) {}

  /** Bus listener: a task reaching `done` may complete a period. Never throws. */
  onEvent(event: EventEnvelope): void {
    if (event.type !== 'task.updated' || !event.project_id) return;
    const data = event.data as { to?: unknown; from?: unknown } | undefined;
    if (data?.to !== 'done' || data.from === 'done') return;
    try {
      this.check(event.project_id);
    } catch (err) {
      this.deps.log?.('retrospective check failed', { project_id: event.project_id, err: String(err) });
    }
  }

  /** Files the retrospective task when the period is complete; returns it (null = not due, off or one is open). */
  check(projectId: string): Task | null {
    const every = projectConfigOf(this.deps.repos, projectId).retrospective.every_tasks;
    if (!every) return null;
    const tasks = this.deps.repos.tasks.list(projectId);
    const retros = tasks.filter(isRetro);
    if (retros.some((t) => !CLOSED.has(t.status))) return null;
    const last = retros.sort((a, b) => (a.created_at < b.created_at ? -1 : 1)).at(-1);
    const done = this.periodDone(projectId, tasks, last, every);
    const since = last?.created_at ?? null;
    if (done.length < every) return null;
    const task = this.deps.tasks.create(
      projectId,
      {
        title: `Retrospective: the last ${done.length} done tasks`,
        type: 'research',
        priority: 3,
        labels: [RETRO_LABEL],
        // Its proposals are tasks of other types: the side-mode task gate lets them through as backlog (VM-225).
        allow_tasks: true,
        description: this.describe(projectId, tasks, done, since),
        acceptance: [
          'recurring causes named with evidence (task keys, run ids) in the handoff',
          `each actionable cause has one proposal: a task labelled ${RETRO_PROPOSAL_LABEL}, or a controller request for prompt, rule or setting changes`,
        ],
      },
      SYSTEM,
    );
    return task;
  }

  /**
   * Tasks done in the current period, in done order. After a retrospective: those whose move to `done` the event log
   * records after the retrospective was created (sequence numbers, not clocks). Before the first one: the last `every`
   * done tasks, so turning the setting on in a long-running project looks back one period, not at its whole history.
   */
  private periodDone(projectId: string, tasks: Task[], last: Task | undefined, every: number): Task[] {
    const done = tasks
      .filter((t) => t.status === 'done' && !isRetro(t) && t.done_at !== null)
      .sort((a, b) => (a.done_at! < b.done_at! ? -1 : a.done_at! > b.done_at! ? 1 : 0));
    if (!last) return done.slice(-every);
    const events = this.deps.repos.events;
    const created = events.list({ task_id: last.id, type: 'task.created', limit: 1, order: 'asc' })[0];
    // Without its creation event (pruned by retention) fall back to the times.
    if (!created) return done.filter((t) => t.done_at! > last.created_at);
    const ids = new Set(
      events
        .list({ project_id: projectId, type: 'task.updated', after_seq: created.seq, order: 'asc' })
        .filter((e) => (e.data as { to?: unknown } | null)?.to === 'done' && e.task_id)
        .map((e) => e.task_id!),
    );
    return done.filter((t) => ids.has(t.id));
  }

  private describe(projectId: string, tasks: Task[], done: Task[], since: string | null): string {
    const repos = this.deps.repos;
    const from = since ?? done[0]!.created_at;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const keyOf = (id: string | null | undefined) => (id ? (byId.get(id)?.key ?? id) : '?');

    const rejections = repos.events
      .list({ project_id: projectId, type: 'task.updated', since: from })
      .filter((e) => (e.data as { action?: unknown } | null)?.action === 'reject')
      .map((e) => ({ key: keyOf(e.task_id), actor: e.actor, note: (e.data as { note?: unknown }).note }));
    const retried = done.filter((t) => t.attempts > 0);
    const runs = repos.runs
      .list({ project_id: projectId, since: from })
      .filter((r: Run) => WORK_MODES.has(r.mode) && FAILED_RUNS.has(r.status));
    const bugs = tasks.filter(
      (t) => t.type === 'bug' && t.created_at >= from && (t.source === 'test' || t.source === 'agent'),
    );

    const lines = [
      `Look back at this project's work since ${from}: ${done.length} tasks reached done. Find what went wrong more ` +
        'than once and propose how to prevent it.',
      '',
      '## How',
      '1. Read the facts below, then the handoffs, notes and run summaries behind them (`vibem task show <KEY>`, the',
      '   run pages); group the failures by cause: a missing or unclear rule, a misleading prompt step, a flaky test,',
      '   a tooling or environment gap, unclear acceptance criteria, tasks too big for one run.',
      '2. Only causes seen at least twice (or once with a high cost) count; one-off mistakes are not proposals.',
      `3. For each cause file one proposal: \`vibem task add "<change>" -d "<cause, evidence, change>" --label ${RETRO_PROPOSAL_LABEL}\``,
      '   (with the milestone owning the area; it lands in backlog for the owner) for code, test or tooling changes;',
      '   `vibem controller request` for a change of a prompt, a project rule or a setting. Do not edit prompts, rules',
      '   or settings yourself.',
      '4. Write the handoff: causes with evidence (task keys, run ids), the proposals filed, what you found no cause',
      '   for. Then `vibem task review` this task.',
      '',
      `## Done tasks (${done.length})`,
      ...list(
        done,
        (t) => `${t.key} ${oneLine(t.title, 120)} (${t.type}${t.attempts > 0 ? `, ${t.attempts + 1} attempts` : ''})`,
      ),
      '',
      `## Rejected by test runs or the owner (${rejections.length})`,
      ...(rejections.length
        ? list(rejections, (r) => `${r.key} by ${r.actor}${typeof r.note === 'string' ? `: ${oneLine(r.note)}` : ''}`)
        : ['- none']),
      '',
      `## Done only after more than one attempt (${retried.length})`,
      ...(retried.length ? list(retried, (t) => `${t.key}: ${t.attempts + 1} attempts`) : ['- none']),
      '',
      `## Failed, lost or limited work runs (${runs.length})`,
      ...(runs.length
        ? list(runs, (r) => {
            const keys = r.task_ids.map(keyOf).join(', ');
            return `${r.id} ${r.mode} ${r.status}${keys ? ` (${keys})` : ''}${r.reason ? `: ${oneLine(r.reason)}` : ''}`;
          })
        : ['- none']),
      '',
      `## Bugs filed by runs (${bugs.length})`,
      ...(bugs.length ? list(bugs, (t) => `${t.key} ${oneLine(t.title, 120)} (${t.status})`) : ['- none']),
    ];
    const text = lines.join('\n');
    return text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX - 1)}…` : text;
  }
}
