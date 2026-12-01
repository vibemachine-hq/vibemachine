/**
 * A run's time limit is fixed when it starts (task VM-171, part D of VM-84): `stamps.max_run_minutes` is the config
 * value at dispatch; the owner's live `time_limit` (`control.max_run_minutes`) is the only thing that moves it. The
 * run's system log says so when the session starts (`limit 120 min (config at start) · ends 17:33 UTC`), and a later
 * change of `modes.<mode>.max_run_minutes` adds a line to each running run it would have concerned ("applies to the
 * next runs; this run ends at …"), so nobody mistakes the new value for the running run's.
 */
import { resolveConfig, WORK_MODES, type ConfigOverrides, type Project, type Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { RunLogService } from './run-log.js';
import { ENDED_RUN_STATUSES } from './service.js';

/** `17:33 UTC` (same day) or `2026-12-02 01:10 UTC`. */
export function utcTime(ms: number, now: number): string {
  const iso = new Date(ms).toISOString();
  const day = iso.slice(0, 10);
  return `${day === new Date(now).toISOString().slice(0, 10) ? '' : `${day} `}${iso.slice(11, 16)} UTC`;
}

/** The run's effective limit and where it comes from; null without a limit or before it started. */
export function runLimit(
  run: Pick<Run, 'started_at' | 'control'> & { stamps?: Partial<Pick<Run['stamps'], 'max_run_minutes'>> | null },
): { minutes: number; source: 'owner' | 'config at start'; ends_at: number } | null {
  const owner = run.control?.max_run_minutes ?? null;
  const minutes = owner ?? run.stamps?.max_run_minutes ?? null;
  if (minutes === null || !run.started_at) return null;
  return {
    minutes,
    source: owner !== null ? 'owner' : 'config at start',
    ends_at: Date.parse(run.started_at) + minutes * 60_000,
  };
}

/** The system-log line when the session starts: `limit 120 min (config at start) · ends 17:33 UTC`. */
export function limitLine(run: Parameters<typeof runLimit>[0], now: number): string | null {
  const l = runLimit(run);
  if (!l) return null;
  return `limit ${l.minutes} min (${l.source === 'owner' ? 'set by the owner' : 'config at start'}) · ends ${utcTime(l.ends_at, now)}`;
}

export interface LimitDriftDeps {
  repos: Pick<Repositories, 'runs' | 'projects'> & Partial<Pick<Repositories, 'config'>>;
  runLog: Pick<RunLogService, 'record'>;
  now?: () => number;
}

/** `config.changed` → a system-log line on each live work run whose mode's `max_run_minutes` it touched. */
export class LimitDrift {
  constructor(private readonly deps: LimitDriftDeps) {}

  onEvent(event: { type: string; project_id?: string | null; data?: unknown }): void {
    if (event.type !== 'config.changed') return;
    const data = (event.data ?? {}) as { layer?: unknown; paths?: unknown };
    const paths = Array.isArray(data.paths) ? (data.paths as unknown[]).filter((p) => typeof p === 'string') : [];
    const modes = new Set<string>();
    for (const p of paths as string[]) {
      if (p === 'modes') for (const m of WORK_MODES) modes.add(m);
      const m = /^modes\.([a-z]+)(?:\.max_run_minutes)?$/.exec(p);
      if (m) modes.add(m[1]!);
    }
    if (modes.size === 0) return;
    const projectId = data.layer === 'project' ? (event.project_id ?? null) : null;
    if (data.layer === 'project' && !projectId) return;
    const now = (this.deps.now ?? Date.now)();
    const global = (this.deps.repos.config?.get()?.data ?? {}) as ConfigOverrides;
    const runs = (this.deps.repos.runs.list(projectId ? { project_id: projectId } : {}) as Run[]).filter(
      (r) => modes.has(r.mode) && r.started_at && !ENDED_RUN_STATUSES.has(r.status),
    );
    for (const run of runs) {
      const atStart = run.stamps?.max_run_minutes;
      if (atStart === undefined || atStart === null) continue; // no snapshot (older run) or no limit
      const project = this.deps.repos.projects.get(run.project_id) as Project | undefined;
      if (!project) continue;
      let next: number;
      try {
        const config = resolveConfig({ global, project: project.config_overrides as ConfigOverrides }).config;
        next = (config.modes as Record<string, { max_run_minutes: number }>)[run.mode]!.max_run_minutes;
      } catch {
        continue;
      }
      const l = runLimit(run)!;
      const ends = utcTime(l.ends_at, now);
      const detail =
        next === atStart
          ? `Config changed after this run started: modes.${run.mode}.max_run_minutes is ${next} min again, as at its start — this run ends at ${ends}`
          : `Config changed after this run started: modes.${run.mode}.max_run_minutes ${atStart} → ${next} min — applies to the next runs; this run ends at ${ends}` +
            (l.source === 'owner' ? ` (the owner set its limit to ${l.minutes} min)` : '');
      this.deps.runLog.record(run.id, { step: 'session', state: 'info', detail });
    }
  }
}
