/**
 * Runs of a project (task 66): list filters as URL params, the list query, and small run helpers shared by the runs
 * list and the run page (short label, duration, which actions a run allows).
 */
import type { Run, RunGitStatus, RunMonitor, Task, UiMode } from '@vibem/shared';
import { ApiError } from '../../lib/api.js';
import { usd } from '../../ui/format.js';

/**
 * Failed-like statuses (VM-400): a run that failed or was lost with its node. Both are failures the owner has to
 * notice — red pill, the "Why it failed" expansion in the runs list, Diagnose on the run page — and both are the
 * list's Failed filter.
 */
const FAILED = ['failed', 'lost'] as const;
export const FAILED_STATUSES: ReadonlySet<string> = new Set(FAILED);

export function isFailedLike(status: string): boolean {
  return FAILED_STATUSES.has(status);
}

/** Status groups of the list's segmented filter; `statuses` is the `filter[status]` any-of value. */
export const STATUS_GROUPS = [
  { key: 'all', label: 'All', statuses: null },
  // An idle controller/chat session (task 360) is still open: the next message resumes it.
  { key: 'active', label: 'Live', statuses: ['queued', 'starting', 'running', 'idle'] },
  { key: 'succeeded', label: 'Succeeded', statuses: ['succeeded'] },
  { key: 'failed', label: 'Failed', statuses: FAILED },
  { key: 'stopped', label: 'Stopped', statuses: ['stopped', 'yielded', 'limited'] },
] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number]['key'];

/** The groups' names; simple mode calls the stopped runs "Ended", the word on their rows (VM-2511). */
export function statusGroupLabels(mode: UiMode): Record<StatusGroup, string> {
  const labels = Object.fromEntries(STATUS_GROUPS.map((g) => [g.key, g.label])) as Record<StatusGroup, string>;
  return mode === 'simple' ? { ...labels, stopped: 'Ended' } : labels;
}

/**
 * Modes the list's mode select offers. Research and design are task types of dev runs (VM-1727/VM-1841): runs
 * recorded before keep their mode and a saved `?mode=research|design` link still filters them
 * ({@link LEGACY_LIST_MODES}), but the select no longer offers them.
 */
export const LIST_MODES = ['dev', 'test', 'merge', 'controller', 'chat'] as const;
/** Run modes of old runs only (VM-1841): accepted from the URL, shown in the select only while selected. */
export const LEGACY_LIST_MODES = ['research', 'design'] as const;
export type ListMode = (typeof LIST_MODES)[number] | (typeof LEGACY_LIST_MODES)[number];

/** The modes the select lists: the offered ones, plus a legacy mode while a saved link filters by it. */
export function listModeOptions(current: ListMode | null): ListMode[] {
  return current && !(LIST_MODES as readonly string[]).includes(current) ? [...LIST_MODES, current] : [...LIST_MODES];
}

export interface RunFilter {
  group: StatusGroup;
  mode: ListMode | null;
}

/** How often a run's monitor is asked again while its node is not connected (409). */
const MONITOR_DISCONNECTED_MS = 60_000;

/**
 * When to ask `GET /runs/:id/monitor` again (VM-2722): every `everyMs`, also after a lost connection, a busy node or a
 * restarting master, so the numbers go on by themselves; seldom while the node is not connected; never once the
 * master refused (no right, no such run).
 */
export function monitorPollMs(error: unknown, everyMs: number): number | false {
  if (!(error instanceof ApiError)) return everyMs;
  if (error.status === 409) return Math.max(everyMs, MONITOR_DISCONNECTED_MS);
  return [400, 401, 403, 404].includes(error.status) ? false : everyMs;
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
    mode: ([...LIST_MODES, ...LEGACY_LIST_MODES] as readonly string[]).includes(m ?? '') ? (m as ListMode) : null,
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

/**
 * The run's start fact for the list and the run meta (VM-391): `started` once it started, `queued` while it waits,
 * `created` for a run that ended before it started (it never reads "queued" once it is over).
 */
export function startFact(run: Pick<Run, 'started_at' | 'created_at' | 'ended_at' | 'status'>): {
  k: 'started' | 'queued' | 'created';
  at: string;
} {
  if (run.started_at) return { k: 'started', at: run.started_at };
  const ended = !!run.ended_at || !LIVE_STATUSES.has(run.status);
  return { k: ended ? 'created' : 'queued', at: run.created_at };
}

/** A run that ended before it started used no tokens: its list cells say "–", not "0 / 0" (VM-393). */
export function noUsage(run: Pick<Run, 'started_at' | 'usage'>): boolean {
  const u = run.usage;
  return !run.started_at && u.input === 0 && u.output === 0 && u.cache_read === 0 && u.cost_usd === 0;
}

/**
 * The run's cost; `≈` while part of it is the running turn's estimate (task VM-938: `usage.live`, replaced by the
 * provider's figures at the turn's result).
 */
export function costText(run: Pick<Run, 'usage'>): string {
  return `${(run.usage.live?.cost_usd ?? 0) > 0 ? '≈' : ''}${usd(run.usage.cost_usd)}`;
}

/** Tooltip of live usage figures (task VM-938); undefined when every turn is settled. */
export function liveTitle(run: Pick<Run, 'usage'>): string | undefined {
  return run.usage.live ? 'Includes the running turn: estimated until its result' : undefined;
}

/** Stop applies to runs that have not ended (a queued run ends `stopped` at once). */
export function canStop(run: Pick<Run, 'status'>): boolean {
  return LIVE_STATUSES.has(run.status);
}

/** Steering is a live message into a running Claude session (Codex exec takes no live input, API 409). */
export function canSteer(run: Pick<Run, 'status' | 'provider'>): boolean {
  return run.status === 'running' && run.provider === 'claude';
}

// ── Live monitor (task 185, SPEC §17.29) ─────────────────────────────────────

export type MonitorProcess = RunMonitor['processes'][number];

/**
 * Processes as a tree in display order: each with its depth (children under their parent, by pid). Processes whose
 * parent is not in the list are roots (the container's init, re-parented background jobs).
 */
export function processTree(list: readonly MonitorProcess[]): { p: MonitorProcess; depth: number }[] {
  const pids = new Set(list.map((p) => p.pid));
  const kids = new Map<number, MonitorProcess[]>();
  const roots: MonitorProcess[] = [];
  for (const p of list) {
    if (p.ppid !== p.pid && pids.has(p.ppid)) {
      const k = kids.get(p.ppid) ?? [];
      k.push(p);
      kids.set(p.ppid, k);
    } else roots.push(p);
  }
  const out: { p: MonitorProcess; depth: number }[] = [];
  const seen = new Set<number>();
  const walk = (p: MonitorProcess, depth: number) => {
    if (seen.has(p.pid)) return; // a pid cycle in a bad snapshot must not loop
    seen.add(p.pid);
    out.push({ p, depth });
    for (const c of (kids.get(p.pid) ?? []).sort((a, b) => a.pid - b.pid)) walk(c, depth + 1);
  };
  for (const r of roots.sort((a, b) => a.pid - b.pid)) walk(r, 0);
  // Anything left (only reachable through a cycle) is listed flat.
  for (const p of list) if (!seen.has(p.pid)) out.push({ p, depth: 0 });
  return out;
}

/** `1h 05m` / `12m` / `40s` for a process age. */
export function elapsed(s: number): string {
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

type LimitRun = Pick<Run, 'control'> & { stamps?: Partial<Pick<Run['stamps'], 'max_run_minutes'>> | null };

/**
 * The run's time limit in minutes: a manual one (control) first, else the limit it started with (task VM-171), else
 * the mode's config value (runs from before the snapshot).
 */
export function timeLimit(run: LimitRun, configMinutes: number | null | undefined): number | null {
  return run.control?.max_run_minutes ?? run.stamps?.max_run_minutes ?? configMinutes ?? null;
}

/**
 * Where the limit comes from and how it relates to today's config (task VM-171): `set by the owner`, `config at
 * start` (with `config now N min — next runs` when it changed since), or `config` for runs from before the snapshot.
 */
export function limitSource(run: LimitRun, configMinutes: number | null | undefined): string {
  if (run.control?.max_run_minutes != null) return 'set by the owner';
  const atStart = run.stamps?.max_run_minutes;
  if (atStart == null) return 'config';
  return configMinutes != null && configMinutes !== atStart
    ? `config at start; config now ${configMinutes} min — next runs`
    : 'config at start';
}

/** `17:33` local time of the run's deadline (started_at + limit), with the day when it is not today. */
export function deadlineText(startedAt: string, limitMinutes: number, now = Date.now()): string {
  const end = new Date(Date.parse(startedAt) + limitMinutes * 60_000);
  const time = end.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return end.toDateString() === new Date(now).toDateString()
    ? time
    : `${end.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

/** Whole minutes a run is past its deadline (started_at + limit); 0 while it is within it (VM-392). */
export function minutesOver(startedAt: string, limitMinutes: number, now = Date.now()): number {
  return Math.max(0, Math.floor((now - Date.parse(startedAt)) / 60_000) - limitMinutes);
}

/** "−30" would not lower the limit (it is already at or below the minutes run + 5): disabled (VM-392). */
export function canShorten(limit: number | null, ranMinutes: number): boolean {
  return limit === null || nextTimeLimit(limit, -30, ranMinutes) < limit;
}

/**
 * Next time limit for "+30 min" / "−30 min": never below the minutes already run + 5 (a shorter limit would stop the
 * run at once — that is what Stop is for), at least 1.
 */
export function nextTimeLimit(current: number | null, delta: number, ranMinutes: number): number {
  const base = current ?? Math.ceil(ranMinutes) + 30;
  return Math.max(1, Math.ceil(ranMinutes) + 5, base + delta);
}

/** Current CPU/memory limits: manual ones first, else the limits the run started with. */
export function runLimits(run: Pick<Run, 'control' | 'resources'>): { cpus: number | null; memory_mb: number | null } {
  return {
    cpus: run.control?.cpus ?? run.resources?.limits.cpus ?? null,
    memory_mb: run.control?.memory_mb ?? run.resources?.limits.memory_mb ?? null,
  };
}

/**
 * What the Live limits dialog's fields ask for: the changed limits, and what is wrong with a field in words. A limit the
 * run has cannot be removed while it is on, only changed (VM-2620).
 */
export function limitsChange(
  lim: ReturnType<typeof runLimits>,
  cpus: string,
  mem: string,
): { change: { cpus?: number; memory_mb?: number }; cpus: string | null; mem: string | null } {
  const keep = (what: string, value: string) =>
    `The ${what} limit cannot be removed while the run is on. Enter a value, or ${value} to keep it.`;
  const [c, m] = [Number(cpus), Number(mem)];
  const cpusProblem = !cpus.trim()
    ? lim.cpus === null
      ? null
      : keep('CPU', String(lim.cpus))
    : c > 0 && c <= 256
      ? null
      : 'Enter a number above 0, at most 256.';
  const memProblem = !mem.trim()
    ? lim.memory_mb === null
      ? null
      : keep('memory', String(lim.memory_mb))
    : Number.isInteger(m) && m >= 64
      ? null
      : 'Enter a whole number, at least 64.';
  return {
    change: {
      ...(cpus.trim() && !cpusProblem && c !== lim.cpus ? { cpus: c } : {}),
      ...(mem.trim() && !memProblem && m !== lim.memory_mb ? { memory_mb: m } : {}),
    },
    cpus: cpusProblem,
    mem: memProblem,
  };
}

/** Memory used of its limit, one unit for both: `3.6 of 4 GB`, `512 of 768 MB`; `–` for what is not known. */
export function memoryUse(used: number | null | undefined, max: number | null): string {
  if (max !== null && max < 1024) return `${used == null ? '–' : Math.round(used)} of ${Math.round(max)} MB`;
  const gb = (v: number) => (v / 1024).toFixed(1);
  return `${used == null ? '–' : gb(used)} of ${max === null ? '–' : Number(gb(max))} GB`;
}

/** Active test sessions among the listed runs (task VM-333: several with `workflow.max_merge_test_runs`). */
export function activeTestSessions(runs: readonly Pick<Run, 'mode' | 'status'>[]): number {
  const active: readonly string[] = STATUS_GROUPS.find((g) => g.key === 'active')!.statuses;
  return runs.filter((r) => r.mode === 'test' && active.includes(r.status)).length;
}

/**
 * Automatic OOM retries (task VM-322): the killed run's id → the run that retried it with a raised memory limit,
 * from the runs at hand (a retry stamps `resources.limit_source: oom_retry` and `oom_retry_of`).
 */
export function oomRetries<R extends Pick<Run, 'id' | 'resources'>>(runs: readonly R[]): Map<string, R> {
  const out = new Map<string, R>();
  for (const r of runs) {
    const of = r.resources?.limit_source === 'oom_retry' ? r.resources.oom_retry_of : undefined;
    if (of) out.set(of, r);
  }
  return out;
}

/**
 * `GET /runs` query that finds the OOM retry of a killed run (VM-2735): the master starts it as soon as the run ended, so
 * the runs created in the minutes after that; the project's newest runs miss it once enough others followed.
 */
export function oomRetryQuery(run: Pick<Run, 'project_id' | 'ended_at'>) {
  const window = run.ended_at
    ? {
        filter: {
          created_at: { gte: run.ended_at, lte: new Date(Date.parse(run.ended_at) + 10 * 60_000).toISOString() },
        },
      }
    : {};
  return { project: run.project_id, limit: 100, ...window };
}

/** `900 MB`, `3.9 GB` (task VM-441). */
export function memoryText(mb: number): string {
  return mb < 1024 ? `${Math.round(mb)} MB` : `${(Math.round((mb / 1024) * 10) / 10).toString()} GB`;
}

/**
 * "peak 3.9 GB of 4 GB" for an ended run (task VM-441): its node's measurement against its limit; "peak — of 4 GB"
 * when the node did not measure it (older nodes); null while it runs or without a known limit.
 */
export function peakMemoryText(run: Pick<Run, 'status' | 'resources' | 'resources_used'>): string | null {
  if (LIVE_STATUSES.has(run.status)) return null;
  const used = run.resources_used ?? null;
  const limit = used?.limit_mb ?? run.resources?.limits.memory_mb ?? null;
  const peak = used?.peak_memory_mb ?? null;
  if (peak === null && limit === null) return null;
  return `peak ${peak === null ? '—' : memoryText(peak)}${limit === null ? '' : ` of ${memoryText(limit)}`}`;
}

/** One line of the run page's Branches card (task VM-944). */
export interface BranchLine {
  repo: string;
  branch: string;
  /** What the remote has, then the local commits: `3 local commits, not pushed yet`, `pushed abc1234`, … */
  parts: { text: string; sha?: string; tone?: 'ok' | 'warn' | 'muted' }[];
  error: string | null;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The Branches card (task VM-944) from `GET /runs/:id/git`: per repo the run branch, then before the first push
 * `3 local commits, not pushed yet · abc1234`, after it `pushed abc1234` and any newer local commits.
 */
export function branchLines(status: Pick<RunGitStatus, 'repos'>): BranchLine[] {
  return status.repos.map((r) => {
    const parts: BranchLine['parts'] = [];
    const short = (sha: string) => sha.slice(0, 7);
    if (!r.pushed) {
      if (r.commits === 0) parts.push({ text: r.error ? 'local commits unknown' : 'no commits yet', tone: 'muted' });
      else {
        parts.push({ text: `${plural(r.commits, 'local commit')}, not pushed yet`, tone: 'warn' });
        if (r.sha) parts.push({ text: short(r.sha), sha: r.sha });
      }
    } else {
      parts.push({ text: `pushed ${short(r.pushed.sha)}`, sha: r.pushed.sha, tone: 'ok' });
      if (r.unpushed === null) {
        if (!r.error) {
          parts.push({ text: 'local branch differs', tone: 'warn' });
          if (r.sha) parts.push({ text: short(r.sha), sha: r.sha });
        }
      } else if (r.unpushed > 0) {
        parts.push({ text: `${plural(r.unpushed, 'newer local commit')}`, tone: 'warn' });
        if (r.sha) parts.push({ text: short(r.sha), sha: r.sha });
      }
    }
    return { repo: r.repo, branch: r.branch, parts, error: r.error };
  });
}

/** One per-task merge of a run (VM-1648, workflow v2): a task's repo merged on review by this run. */
export interface TaskMergeLine {
  key: string;
  repo: string;
  sha: string;
  base: string;
  at: string;
  /** Paths the merge changed (from the merge base); 0 = unknown. */
  paths: number;
}

/** The per-task merges this run made (`task.merged` records with its `run_id`), oldest first. */
export function taskMergeLines(runId: string, tasks: readonly Pick<Task, 'key' | 'merged'>[]): TaskMergeLine[] {
  return tasks
    .flatMap((t) =>
      Object.entries(t.merged ?? {})
        .filter(([, m]) => m.run_id === runId)
        .map(([repo, m]) => ({ key: t.key, repo, sha: m.sha, base: m.base, at: m.at, paths: m.paths.length })),
    )
    .sort((a, b) => (a.at === b.at ? a.key.localeCompare(b.key) : a.at < b.at ? -1 : 1));
}

// ── Simple mode (VM-2200, research VM-2180 page C) ──────────────────────────────────────────────────────────
// What the runs list shows in each interface mode. Expert keeps every panel, filter and column; simple mode says what
// each run worked on and leaves out analytics (work cycle, models, flaky tests, failures) and accounting (model, tokens, cost).

/** The runs table's columns, in order (keys of `runColumns`). */
export const RUN_LIST_COLUMNS = [
  'run',
  'status',
  'node',
  'model',
  'time',
  'tasks',
  'duration',
  'tokens',
  'cost',
] as const;
export type RunListColumn = (typeof RUN_LIST_COLUMNS)[number];

/** The desktop table's columns: all in expert mode; Run, Status, Started and Duration in simple mode. */
export function runListColumns(mode: UiMode): readonly RunListColumn[] {
  return mode === 'simple' ? ['run', 'status', 'time', 'duration'] : RUN_LIST_COLUMNS;
}

/** The runs page's parts around the list per mode: the analytics panels and the mode filter. */
export interface RunListParts {
  cycle: boolean;
  models: boolean;
  flaky: boolean;
  failures: boolean;
  modeFilter: boolean;
  /** In the Run cell / card head: the lane badge and the commit count. */
  lane: boolean;
  commits: boolean;
  /** Phone card: the model · node · account line, peak memory, tokens, cost and the task count. */
  machineLine: boolean;
  peak: boolean;
  tokens: boolean;
  cost: boolean;
  taskCount: boolean;
}

export function runListParts(mode: UiMode): RunListParts {
  const expert = mode !== 'simple';
  return {
    cycle: expert,
    models: expert,
    flaky: expert,
    failures: expert,
    modeFilter: expert,
    lane: expert,
    commits: expert,
    machineLine: expert,
    peak: expert,
    tokens: expert,
    cost: expert,
    taskCount: expert,
  };
}

/** The first task a run worked on (key and title from the project's task list) and how many more; null without one. */
export function runTaskRef(
  run: Pick<Run, 'task_ids'>,
  tasks: ReadonlyMap<string, Pick<Task, 'key' | 'title'>>,
): { key: string; title: string; more: number } | null {
  const first = run.task_ids.map((id) => tasks.get(id)).find((t) => t !== undefined);
  if (!first) return null;
  return { key: first.key, title: first.title, more: run.task_ids.length - 1 };
}

/** The Run cell's hover text in simple mode: where it ran and what it cost (the run view has the rest). */
export function runHoverText(run: Pick<Run, 'id' | 'usage'>, node: string, account: string): string {
  const parts = [shortRun(run.id), `${node} · ${account}`];
  if (run.usage.cost_usd > 0) parts.push(costText(run));
  return parts.join(' · ');
}

// ── Simple mode run view (VM-2201, research VM-2180 page C) ─────────────────────────────────────────────────
// Expert keeps every header action, fact, tab and card; simple mode leads with what the run works on and moves the
// engineering detail behind one More fold and the Details tab.

export type RunTab = 'transcript' | 'live' | 'log' | 'artifacts' | 'details';

/** The run view's tabs: Live (while active) and Log are expert only; a link to one of them still opens it. */
export function runTabs(mode: UiMode, live: boolean, current?: RunTab): RunTab[] {
  const all: RunTab[] = live
    ? ['transcript', 'live', 'log', 'artifacts', 'details']
    : ['transcript', 'log', 'artifacts', 'details'];
  if (mode !== 'simple') return all;
  return all.filter((t) => (t !== 'live' && t !== 'log') || t === current);
}

/** What the run view's header, transcript and side column show per mode. */
export interface RunViewParts {
  /** The header's lane badge, Terminal and Take over. */
  lane: boolean;
  terminal: boolean;
  takeover: boolean;
  /** The Branches card in the side column. */
  branches: boolean;
  /** "· config" after the time bar's end time. */
  limitSource: boolean;
  /** The transcript without session, usage and tool-debugging controls. */
  leanTranscript: boolean;
  /** The ⋮ menu with "Push the branch now" and the Test machines card (VM-2829). */
  manage: boolean;
}

export function runViewParts(mode: UiMode): RunViewParts {
  const expert = mode !== 'simple';
  return {
    lane: expert,
    terminal: expert,
    takeover: expert,
    branches: expert,
    limitSource: expert,
    leanTranscript: !expert,
    manage: expert,
  };
}

/** Facts simple mode keeps behind the More fold; the others besides the time facts show only in Details. */
const MORE_FACTS: ReadonlySet<string> = new Set(['node', 'account', 'model', 'cost']);
/** The time facts (started / queued / created, ended): shown in both modes. */
const TIME_FACTS: ReadonlySet<string> = new Set(['started', 'queued', 'created', 'ended']);

/**
 * The header facts by key (`node`, `account`, `model`, `image`, `gpu`, `tokens`, `cost`, `peak memory`, `started`…,
 * `ended`, `commits`): every one shown in expert mode; in simple mode the time facts shown, node / account / model /
 * cost behind More, the rest only in the Details tab.
 */
export function splitRunFacts<K extends string>(keys: readonly K[], mode: UiMode): { shown: K[]; more: K[] } {
  if (mode !== 'simple') return { shown: [...keys], more: [] };
  return { shown: keys.filter((k) => TIME_FACTS.has(k)), more: keys.filter((k) => MORE_FACTS.has(k)) };
}
