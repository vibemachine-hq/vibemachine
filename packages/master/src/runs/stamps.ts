/**
 * Version stamping helpers (SPEC §17.7, task 156): stable short hashes of configs and prompts, MCP stamps, and the
 * `GET /runs/stats` grouping.
 */
import { createHash } from 'node:crypto';
import type { McpServer, Run, RunGroup, RunGroupField, RunMcpStamp, RunStats } from '@vibem/shared';
import { ENDED_RUN_STATUSES } from './service.js';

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

/** The value of a group field of a run (top-level columns or stamps). */
function fieldOf(run: Run, field: RunGroupField): string | null {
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

/** Groups runs by the fields: counts per outcome and summed usage, largest groups first (at most 500). */
export function groupRuns(runs: readonly Run[], by: readonly RunGroupField[]): RunStats {
  const groups = new Map<string, RunGroup>();
  for (const run of runs) {
    const key = Object.fromEntries(by.map((f) => [f, fieldOf(run, f)]));
    const id = JSON.stringify(by.map((f) => key[f]));
    let g = groups.get(id);
    if (!g) {
      g = { key, runs: 0, succeeded: 0, failed: 0, other: 0, active: 0, input: 0, output: 0, cost_usd: 0 };
      groups.set(id, g);
    }
    g.runs++;
    if (run.status === 'succeeded') g.succeeded++;
    else if (run.status === 'failed') g.failed++;
    else if (ENDED_RUN_STATUSES.has(run.status)) g.other++;
    else g.active++;
    g.input += run.usage.input;
    g.output += run.usage.output;
    g.cost_usd += run.usage.cost_usd;
  }
  const sorted = [...groups.values()].sort(
    (a, b) => b.runs - a.runs || JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
  );
  for (const g of sorted) g.cost_usd = Math.round(g.cost_usd * 1e6) / 1e6;
  return { group_by: [...by], groups: sorted.slice(0, MAX_GROUPS), total: runs.length };
}
