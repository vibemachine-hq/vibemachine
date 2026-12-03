/**
 * Update packages on a node (task VM-489): one owner action that brings the node's software up to date and says what
 * it did. Steps, each optional:
 * - tools: the catalog tools installed on the node go to their latest versions now — the `tool_update` runner with
 *   `apply` (offered versions install like policy `auto`, smoke-tested, the previous version kept; `manual` tools stay);
 * - nix: the shared and project Nix profiles converge to the cluster's pinned nixpkgs revision — the `package_sync`
 *   runner.
 * Running sessions keep the versions they started with (tool versions live side by side, Nix profiles are store-path
 * generations), so nothing waits for runs. OS packages are never touched here: the result lists what the node
 * reports pending, and applying them takes the approved-plan path (`POST /nodes/:id/update`, task VM-196).
 *
 * Afterwards: the result is the job's (`PackagesUpdateResult`, the node page's summary card), what changed goes into
 * the day's grouped "Updated …" item of the updates digest (task VM-488), failures keep their own health items, and
 * the event `node.packages_updated` lands in the node's activity (audit).
 */
import type { JsonObject, Node } from '@vibem/shared';
import type { EventBus } from '../events/index.js';
import type { JobContext, JobRunner } from '../jobs/service.js';

export const PACKAGES_UPDATE_JOB = 'packages_update';

export interface PackagesUpdateSteps {
  tools: boolean;
  nix: boolean;
}

/** The job input of an update of one node. */
export function packagesUpdateJob(nodeId: string, createdBy: string, steps: PackagesUpdateSteps) {
  return {
    kind: PACKAGES_UPDATE_JOB,
    scope: 'node' as const,
    node_id: nodeId,
    runs_on: 'master' as const,
    params: { node_id: nodeId, tools: steps.tools, nix: steps.nix },
    max_attempts: 1,
    created_by: createdBy,
  };
}

export interface PackagesUpdateResult {
  node_id: string;
  node_name: string;
  tools: {
    ran: boolean;
    updated: { name: string; from: string | null; to: string }[];
    failed: { name: string; latest: string | null; error: string }[];
    up_to_date: string[];
    /** Policy `manual` or not installed on the node. */
    skipped: string[];
    error: string | null;
  };
  nix: {
    ran: boolean;
    revision: string | null;
    installed: string[];
    removed: string[];
    failed: { attr: string; error: string }[];
    /** Nothing wanted and nothing installed: Nix was left alone. */
    nothing: boolean;
    error: string | null;
  };
  os: {
    /** What the node's last check reports pending; null = it never reported. */
    pending: number | null;
    security: number;
    packages: string[];
    reboot_required: boolean | null;
  };
}

export interface PackagesUpdateDeps {
  nodes: { load(id: string): Node };
  /** The `tool_update` runner (built without the digest: this job reports once for both steps). */
  tools: JobRunner;
  /** The `package_sync` runner. */
  nix: JobRunner;
  /** The day's grouped "Updated …" item (task VM-488). */
  digest?: { applied(node: Pick<Node, 'name'>, what: readonly string[]): unknown };
  events?: EventBus;
}

type ToolLine = {
  outcome: string;
  current: string | null;
  latest: string | null;
  error?: string;
  previous?: string | null;
};
type Profile = {
  scope: string;
  project_id?: string;
  installed?: string[];
  removed?: string[];
  failed?: { attr: string; error: string }[];
  packages?: { attr: string; version: string | null }[];
};

/** Lines for the digest item: `claude 2.1.0 → 2.2.0`, `nix ripgrep 14.1.1`. */
export function updatedLines(r: Pick<PackagesUpdateResult, 'tools' | 'nix'>): string[] {
  return [
    ...r.tools.updated.map((t) => `${t.name} ${t.from ?? 'none'} → ${t.to}`),
    ...r.nix.installed.map((a) => `nix ${a}`),
  ];
}

/** One line: `2 tools updated, 1 failed · 3 Nix packages installed · 12 OS updates pending`. */
export function packagesUpdateSummary(r: PackagesUpdateResult): string {
  const parts: string[] = [];
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  if (r.tools.ran) {
    parts.push(
      r.tools.error
        ? `tools: ${r.tools.error}`
        : r.tools.updated.length || r.tools.failed.length
          ? [
              r.tools.updated.length ? `${n(r.tools.updated.length, 'tool')} updated` : null,
              r.tools.failed.length ? `${n(r.tools.failed.length, 'tool')} failed` : null,
            ]
              .filter(Boolean)
              .join(', ')
          : 'tools up to date',
    );
  }
  if (r.nix.ran) {
    parts.push(
      r.nix.error
        ? `Nix: ${r.nix.error}`
        : r.nix.nothing
          ? 'no Nix packages wanted'
          : r.nix.installed.length || r.nix.failed.length || r.nix.removed.length
            ? [
                r.nix.installed.length ? `${n(r.nix.installed.length, 'Nix package')} installed` : null,
                r.nix.removed.length ? `${r.nix.removed.length} removed` : null,
                r.nix.failed.length ? `${r.nix.failed.length} failed` : null,
              ]
                .filter(Boolean)
                .join(', ')
            : 'Nix packages up to date',
    );
  }
  if (r.os.pending) parts.push(`${n(r.os.pending, 'OS update')} pending`);
  return parts.join(' · ') || 'nothing to do';
}

/** Runs one step's runner with the parent job's context, its progress mapped into [from, to]. */
async function step(runner: JobRunner, ctx: JobContext, params: JsonObject, from: number, to: number, name: string) {
  return runner({
    ...ctx,
    params,
    progress: (pct, message) => ctx.progress(from + ((to - from) * pct) / 100, `${name}: ${message ?? ''}`.trim()),
    log: (line) => ctx.log(`${name}: ${line}`),
  });
}

export function packagesUpdateRunner(deps: PackagesUpdateDeps): JobRunner {
  return async (ctx) => {
    const node = deps.nodes.load(String(ctx.params.node_id));
    const wantTools = ctx.params.tools !== false;
    const wantNix = ctx.params.nix !== false;
    const result: PackagesUpdateResult = {
      node_id: node.id,
      node_name: node.name,
      tools: { ran: wantTools, updated: [], failed: [], up_to_date: [], skipped: [], error: null },
      nix: { ran: wantNix, revision: null, installed: [], removed: [], failed: [], nothing: false, error: null },
      os: { pending: null, security: 0, packages: [], reboot_required: null },
    };
    if (wantTools) {
      try {
        const out = (await step(deps.tools, ctx, { node_id: node.id, apply: true }, 0, wantNix ? 60 : 95, 'tools')) as
          { tools?: Record<string, ToolLine> } | undefined;
        for (const [name, t] of Object.entries(out?.tools ?? {})) {
          if (t.outcome === 'updated') {
            result.tools.updated.push({ name, from: t.previous ?? null, to: t.current ?? t.latest ?? '' });
          } else if (t.outcome === 'failed' || t.outcome === 'error') {
            result.tools.failed.push({ name, latest: t.latest, error: t.error ?? t.outcome });
          } else if (t.outcome === 'up_to_date') result.tools.up_to_date.push(name);
          else result.tools.skipped.push(name);
        }
      } catch (err) {
        ctx.signal.throwIfAborted();
        result.tools.error = (err as Error).message.slice(0, 500);
        ctx.log(`tools: ${result.tools.error}`);
      }
    }
    if (wantNix) {
      try {
        const out = (await step(deps.nix, ctx, { node_id: node.id }, wantTools ? 60 : 0, 95, 'nix')) as
          { skipped?: boolean; revision?: string; profiles?: Profile[] } | undefined;
        result.nix.nothing = out?.skipped === true;
        result.nix.revision = out?.revision ?? null;
        for (const p of out?.profiles ?? []) {
          result.nix.installed.push(...(p.installed ?? []));
          result.nix.removed.push(...(p.removed ?? []));
          result.nix.failed.push(...(p.failed ?? []));
        }
        result.nix.installed = [...new Set(result.nix.installed)].sort();
        result.nix.removed = [...new Set(result.nix.removed)].sort();
      } catch (err) {
        ctx.signal.throwIfAborted();
        result.nix.error = (err as Error).message.slice(0, 500);
        ctx.log(`nix: ${result.nix.error}`);
      }
    }
    const os = node.last_heartbeat?.system?.updates;
    if (os) {
      result.os = {
        pending: os.count,
        security: os.security,
        packages: os.packages.map((p) => `${p.name} ${p.from ?? ''} → ${p.to}`.replace('  ', ' ')),
        reboot_required: os.reboot_required,
      };
    }
    const lines = updatedLines(result);
    try {
      deps.digest?.applied(node, lines);
    } catch (err) {
      ctx.log(`summary item failed: ${(err as Error).message}`);
    }
    const summary = packagesUpdateSummary(result);
    deps.events?.publish({
      type: 'node.packages_updated',
      actor: ctx.job.created_by,
      node_id: node.id,
      summary: `Updated packages on ${node.name}: ${summary}`.slice(0, 500),
      data: { node: node.name, job_id: ctx.job.id, summary, updated: lines } as unknown as JsonObject,
    });
    ctx.progress(100, summary);
    return result as unknown as JsonObject;
  };
}
