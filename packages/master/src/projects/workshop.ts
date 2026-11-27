/**
 * Workshop sleep (SPEC §17.34, task 441). A workshop without activity for `workshop.sleep_after_days` goes dormant:
 * its idle chat/controller sessions end (their work is pushed and merged as usual; the nodes release the worktrees and
 * the orphan sweep removes leftover containers), `dormant_since` is set and its caches become GC candidates. The next
 * run or chat wakes it. With `workshop.archive_after_days`, a workshop dormant that long is archived.
 *
 * Activity = the newest run, task, inbox or memory event of the project (or its creation). Workshops with a queued,
 * starting or running run are awake by definition.
 */
import type { ConfigOverrides, Project, Run } from '@vibem/shared';
import { resolveConfig } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';

const DAY_MS = 24 * 3600_000;
const ACTIVE = new Set<Run['status']>(['queued', 'starting', 'running']);
/** Event types (prefixes) that count as activity of a workshop. */
const ACTIVITY_TYPES = ['run', 'task', 'inbox', 'memory'] as const;

export interface WorkshopSleepOptions {
  repos: Pick<Repositories, 'projects' | 'runs' | 'events' | 'config'>;
  /** Ends an idle session (RunService.stop). */
  stopRun: (run: Run, actor: string, why: string) => Promise<unknown>;
  /** Archives a project (ProjectService.act). */
  archive: (project: Project, actor: string) => unknown;
  events?: EventBus;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export interface WorkshopSweep {
  slept: string[];
  archived: string[];
}

export class WorkshopSleep {
  private readonly now: () => number;

  constructor(private readonly opts: WorkshopSleepOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Puts idle workshops to sleep and archives long-dormant ones; returns the slugs. */
  async sweep(): Promise<WorkshopSweep> {
    const out: WorkshopSweep = { slept: [], archived: [] };
    const { repos } = this.opts;
    const now = this.now();
    for (const project of repos.projects.list()) {
      if (project.kind !== 'workshop' || project.internal) continue;
      if (project.status !== 'active' && project.status !== 'paused') continue;
      let config;
      try {
        config = resolveConfig({
          global: (repos.config.get()?.data ?? {}) as ConfigOverrides,
          project: project.config_overrides as ConfigOverrides,
        }).config.workshop;
      } catch {
        continue; // invalid stored config: leave the workshop alone
      }
      if (project.dormant_since) {
        const days = config.archive_after_days;
        if (days !== null && now - Date.parse(project.dormant_since) >= days * DAY_MS) {
          this.opts.archive(project, 'system');
          out.archived.push(project.slug);
        }
        continue;
      }
      const days = config.sleep_after_days;
      if (days === null) continue;
      const runs = repos.runs.list({ project_id: project.id });
      if (runs.some((r) => ACTIVE.has(r.status))) continue;
      const last = this.lastActivity(project, runs);
      if (now - last < days * DAY_MS) continue;
      for (const run of runs.filter((r) => r.status === 'idle')) {
        await this.opts.stopRun(run, 'system', `workshop ${project.slug} went dormant`).catch((err: unknown) =>
          this.opts.log?.('ending an idle session of a dormant workshop failed', {
            run_id: run.id,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      const at = new Date(now).toISOString();
      repos.projects.update(project.id, { dormant_since: at });
      this.opts.events?.publish({
        type: 'project.dormant',
        project_id: project.id,
        actor: 'system',
        summary: `workshop ${project.name} is dormant after ${days} idle days`,
        data: { since: at, idle_days: days, last_activity: new Date(last).toISOString() },
      });
      out.slept.push(project.slug);
    }
    return out;
  }

  private lastActivity(project: Project, runs: readonly Run[]): number {
    let last = Date.parse(project.created_at);
    for (const r of runs) {
      for (const t of [r.created_at, r.started_at, r.ended_at]) if (t) last = Math.max(last, Date.parse(t));
    }
    const event = this.opts.repos.events.list({ project_id: project.id, types: ACTIVITY_TYPES, limit: 1 })[0];
    if (event) last = Math.max(last, Date.parse(event.ts));
    return last;
  }
}

/** A run or chat starts in a dormant workshop (RunService.start): it is awake again. Returns the updated project. */
export function wakeWorkshop(
  repos: Pick<Repositories, 'projects'>,
  events: EventBus | undefined,
  project: Project,
  actor: string,
): Project {
  if (!project.dormant_since) return project;
  const updated = repos.projects.update(project.id, { dormant_since: null }) ?? project;
  events?.publish({
    type: 'project.woke',
    project_id: project.id,
    actor,
    summary: `workshop ${project.name} woke up (dormant since ${project.dormant_since.slice(0, 10)})`,
    data: { dormant_since: project.dormant_since },
  });
  return updated;
}
