/**
 * Runs of a project (task 66): list filters as URL params, the list query, and small run helpers shared by the runs
 * list and the run page (short label, duration, which actions a run allows).
 */
import type { Run } from '@vibem/shared';

/** Status groups of the list's segmented filter; `statuses` is the `filter[status]` any-of value. */
export const STATUS_GROUPS = [
  { key: 'all', label: 'All', statuses: null },
  { key: 'active', label: 'Active', statuses: ['queued', 'starting', 'running'] },
  { key: 'succeeded', label: 'Succeeded', statuses: ['succeeded'] },
  { key: 'failed', label: 'Failed', statuses: ['failed', 'lost'] },
  { key: 'stopped', label: 'Stopped', statuses: ['stopped', 'yielded', 'limited'] },
] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number]['key'];

/** Modes a run can have (the mode select of the list). */
export const LIST_MODES = ['dev', 'test', 'merge', 'controller', 'chat'] as const;
export type ListMode = (typeof LIST_MODES)[number];

export interface RunFilter {
  group: StatusGroup;
  mode: ListMode | null;
}

/** Statuses in which a run still produces transcript entries and can be stopped. */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(['queued', 'starting', 'running']);

export function parseRunFilter(params: URLSearchParams): RunFilter {
  // `other` was the Stopped group's old URL value (kept for saved links, task 342).
  const raw = params.get('status');
  const g = raw === 'other' ? 'stopped' : raw;
  const m = params.get('mode');
  return {
    group: STATUS_GROUPS.some((s) => s.key === g) ? (g as StatusGroup) : 'all',
    mode: (LIST_MODES as readonly string[]).includes(m ?? '') ? (m as ListMode) : null,
  };
}

/** Page size of the runs list. */
export const RUNS_PAGE = 50;

/** `GET /runs` query of one page (newest first). */
export function runListQuery(projectId: string, f: RunFilter, cursor?: string): Record<string, unknown> {
  const filter: Record<string, string> = {};
  const statuses = STATUS_GROUPS.find((s) => s.key === f.group)?.statuses;
  if (statuses) filter['status'] = statuses.join(',');
  if (f.mode) filter['mode'] = f.mode;
  return {
    project: projectId,
    limit: RUNS_PAGE,
    ...(Object.keys(filter).length ? { filter } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

export const runsListKey = (projectId: string, f: RunFilter) => ['runs', 'list', projectId, f.group, f.mode] as const;

/** `run 1a2b3c4d`: the last 8 characters of the ULID (the random part, unique enough within a project). */
export function shortRun(id: string): string {
  return `run ${id.slice(-8).toLowerCase()}`;
}

/** `42s`, `12m`, `1h 05m`, `2d 3h`; null before the run started. */
export function runDuration(run: Pick<Run, 'started_at' | 'ended_at'>, now = Date.now()): string | null {
  if (!run.started_at) return null;
  const end = run.ended_at ? Date.parse(run.ended_at) : now;
  const s = Math.max(0, Math.round((end - Date.parse(run.started_at)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Stop applies to runs that have not ended (a queued run ends `stopped` at once). */
export function canStop(run: Pick<Run, 'status'>): boolean {
  return LIVE_STATUSES.has(run.status);
}

/** Steering is a live message into a running Claude session (Codex exec takes no live input, API 409). */
export function canSteer(run: Pick<Run, 'status' | 'provider'>): boolean {
  return run.status === 'running' && run.provider === 'claude';
}
