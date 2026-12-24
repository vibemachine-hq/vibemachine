/**
 * Version stamping helpers (SPEC §17.7, task 156): stable short hashes of configs and prompts, MCP stamps, and the
 * `GET /runs/stats` grouping.
 */
import { createHash } from 'node:crypto';
import {
  runEnded,
  type McpServer,
  type Run,
  type RunGroup,
  type RunGroupField,
  type RunMcpStamp,
  type RunStats,
} from '@vibem/shared';
import { ENDED_RUN_STATUSES } from './service.js';
import { peakMemory, peakPids } from './memory-stats.js';

/** JSON with object keys sorted at every level (arrays keep their order). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
}

/** First 16 hex digits of the sha256 of the canonical JSON (strings are hashed as they are). */
export function stampHash(value: unknown): string {
  const text = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** What a run records about an MCP server it gets. */
export function mcpStamp(s: Pick<McpServer, 'name' | 'version' | 'install' | 'tool_allowlist'>): RunMcpStamp {
  return { name: s.name, revision: s.version, version: s.install?.version ?? null, tools: [...s.tool_allowlist] };
}

/** The values of a group field of a run (top-level columns or stamps; `task_id`: each of its tasks, null = none). */
function valuesOf(run: Run, field: RunGroupField): (string | null)[] {
  if (field === 'task_id') return run.task_ids.length > 0 ? [...new Set(run.task_ids)] : [null];
  return [fieldOf(run, field)];
}

/** The value of a single-valued group field of a run. */
function fieldOf(run: Run, field: Exclude<RunGroupField, 'task_id'>): string | null {
  switch (field) {
    case 'vibem_version':
    case 'node_version':
    case 'cli_version':
    case 'image':
    case 'prompt_hash':
    case 'options_hash':
    case 'config_hash':
      return run.stamps[field];
    default:
      return run[field];
  }
}

const MAX_GROUPS = 500;

/** Interactive modes: their runs are sessions an owner or controller ends, not work that succeeds or fails (VM-410). */
const SESSION_MODES: ReadonlySet<Run['mode']> = new Set(['controller', 'chat']);

/** A run that ends sooner than this after its start counts in `quick_ends` (VM-1655). */
export const QUICK_END_MS = 60_000;

/**
 * When the run started, for its duration. A work run resumed after a usage limit counts from its first start (VM-2040),
 * the wait included: `started_at` is only the start of its last segment. A chat/controller session, which may sleep for
 * days between messages, counts its last segment.
 */
function startOf(run: Run): string | null {
  if (SESSION_MODES.has(run.mode) || !run.started_at) return run.started_at;
  return run.stamps.first_started_at ?? run.started_at;
}

/**
 * Groups runs by the fields: counts per outcome and summed usage, largest groups first (at most 500). `settled` = the
 * tasks each test run verified or rejected (task VM-511): ended test runs add `test_tasks` to their group.
 */
export function groupRuns(
  runs: readonly Run[],
  by: readonly RunGroupField[],
  settled?: ReadonlyMap<string, number>,
): RunStats {
  const groups = new Map<string, RunGroup>();
  const members = new Map<string, Run[]>();
  for (const run of runs) {
    // Every combination of the run's values (a run of several tasks counts once per task with `task_id`).
    let keys: Record<string, string | null>[] = [{}];
    for (const f of by) keys = keys.flatMap((k) => valuesOf(run, f).map((v) => ({ ...k, [f]: v })));
    const start = startOf(run);
    const started = start ? Date.parse(start) : NaN;
    const ended = run.ended_at ? Date.parse(run.ended_at) : NaN;
    const duration = ended >= started ? ended - started : null;
    for (const key of keys) {
      const id = JSON.stringify(by.map((f) => key[f]));
      let g = groups.get(id);
      if (!g) {
        g = {
          key,
          runs: 0,
          succeeded: 0,
          failed: 0,
          other: 0,
          active: 0,
          sessions: 0,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          cost_usd: 0,
          duration_ms: 0,
          timed: 0,
        };
        groups.set(id, g);
        members.set(id, []);
      }
      members.get(id)!.push(run);
      g.runs++;
      // A work run kept on a usage limit is `idle` until it goes on: it has not ended (VM-1794).
      if (!runEnded(run)) g.active++;
      else if (SESSION_MODES.has(run.mode)) g.sessions++;
      else if (run.status === 'succeeded') g.succeeded++;
      else if (run.status === 'failed') g.failed++;
      else g.other++;
      g.input += run.usage.input;
      g.output += run.usage.output;
      g.cache_read += run.usage.cache_read;
      g.cache_write += run.usage.cache_write;
      g.cost_usd += run.usage.cost_usd;
      if (settled && run.mode === 'test' && ENDED_RUN_STATUSES.has(run.status)) {
        g.test_tasks ??= { runs: 0, tasks: 0 };
        g.test_tasks.runs++;
        g.test_tasks.tasks += settled.get(run.id) ?? 0;
      }
      if (duration !== null && ENDED_RUN_STATUSES.has(run.status)) {
        g.duration_ms += duration;
        g.timed++;
        // Ended within a minute (VM-1655): placed on an account at its limit, or failed at once.
        g.quick_ends ??= { runs: 0, limited: 0 };
        if (duration < QUICK_END_MS && !SESSION_MODES.has(run.mode)) {
          g.quick_ends.runs++;
          if (run.status === 'limited') g.quick_ends.limited++;
        }
      }
    }
  }
  // Peak memory per group (task VM-442).
  for (const [id, g] of groups) {
    g.peak_memory = peakMemory(members.get(id)!);
    g.peak_pids = peakPids(members.get(id)!);
  }
  const sorted = [...groups.values()].sort(
    (a, b) => b.runs - a.runs || JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
  );
  for (const g of sorted) g.cost_usd = Math.round(g.cost_usd * 1e6) / 1e6;
  return { group_by: [...by], groups: sorted.slice(0, MAX_GROUPS), total: runs.length };
}
