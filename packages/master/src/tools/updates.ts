/**
 * Scheduled tool updates (SPEC §17.30, task 279). Every `tools.check_interval_hours` (global config) the master queues
 * one `tool_update` job per connected node of protocol ≥ 8; the job compares each catalog tool's `current` on the node
 * with the registry's latest version and acts on the tool's policy:
 * - `auto`: installs it on the node (`tools.update`: install, smoke test, switch; sessions keep their version);
 * - `notify`: the version is a line of the updates digest (one `update` inbox item for everything due, VM-486), with
 *   the command to install it; the job param `apply` ("Update all") installs it like `auto`;
 * - `manual`: nothing (the owner runs `vibem tool update`).
 * Successful automatic updates go into the day's summary item (VM-486). An available update is information, never a
 * health problem: failed updates are the only problem (task VM-488) — the node keeps the old versions and one `health`
 * item per node lists what failed, rewritten by each check and resolved by a check without failures. Tools that are
 * not installed on the node are left to their first use (task 259).
 *
 * With `tools.conformance: on` (default) every update asks the node for the format-drift check of the new claude/codex
 * version (task 217, SPEC §17.31); drift opens one `node` inbox item per tool, version and node
 * ({@link reportConformance}).
 */
import { compareVersions, TOOL_CATALOG, type ToolRegistry } from '@vibem/node';
import {
  isTestNode,
  resolveConfig,
  type ConfigOverrides,
  type Job,
  type JsonObject,
  type Node,
  type NodeToolChange,
  pinsOfKind,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import type { NodeService } from '../nodes/index.js';
import { TOOLS_PROTOCOL } from '../nodes/service.js';
import type { UpdateDigest } from '../updates/digest.js';

export const TOOL_UPDATE_JOB = 'tool_update';
/** How often the scheduler looks for nodes that are due. */
export const TOOL_UPDATE_TICK_MS = 10 * 60_000;

type Repos = Pick<Repositories, 'config' | 'inbox' | 'jobs' | 'projects'>;

/** Versions of a tool pinned by the global config or any project that is not archived (task 280). */
export function pinnedVersions(repos: Pick<Repositories, 'config' | 'projects'>, name: string): string[] {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  const out = new Set<string>();
  for (const project of repos.projects.list()) {
    if (project.status === 'archived') continue;
    try {
      const pin = pinsOfKind(
        resolveConfig({
          ...(global ? { global } : {}),
          project: project.config_overrides as ConfigOverrides,
        }).config.tools.pins,
        'version',
      )[name];
      if (pin) out.add(pin);
    } catch {
      // an invalid project config pins nothing
    }
  }
  try {
    const pin = pinsOfKind(resolveConfig(global ? { global } : {}).config.tools.pins, 'version')[name];
    if (pin) out.add(pin);
  } catch {
    // invalid global config
  }
  return [...out].sort();
}

function toolsConfig(repos: Pick<Repositories, 'config'>) {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  return resolveConfig(global ? { global } : {}).config.tools;
}

/** Whether updates ask for the format-drift check (global config `tools.conformance`, default on; task 217). */
export function conformanceEnabled(repos: Pick<Repositories, 'config'>): boolean {
  try {
    return toolsConfig(repos).conformance === 'on';
  } catch {
    return false; // invalid global config: no real calls
  }
}

/**
 * Opens one `health` inbox item (key `tool-drift:<tool>@<version>@<node>`, task VM-166) when the update's format-drift check found drift (task 217, SPEC §17.31): the real CLI's
 * output no longer matches the mock's output schema, so the mocks (and the adapters) must follow. Returns whether it
 * created one; `ok`, `skipped` and `failed` checks create none.
 */
export function reportConformance(
  repos: Pick<Repositories, 'inbox'>,
  events: EventBus | undefined,
  node: Pick<Node, 'id' | 'name'>,
  change: Pick<NodeToolChange, 'name' | 'current' | 'conformance'>,
): boolean {
  const check = change.conformance;
  if (check?.status !== 'drift' || !change.current) return false;
  const title = `Format drift: ${change.name} ${change.current} on ${node.name} no longer matches the mock`;
  if (repos.inbox.list({ status: 'open' }).some((i) => i.title === title)) return false;
  const drift = (check.drift ?? []).slice(0, 20);
  const { created } = new HealthItems({ repos, events }).raise({
    key: `tool-drift:${change.name}@${change.current}@${node.id}`,
    node_id: node.id,
    title,
    context:
      `After the update to ${change.name} ${change.current}, one cheap real call` +
      `${check.account ? ` (node login ${check.account})` : ''} printed output that differs from the mock CLI's ` +
      `output schema (packages/agent-adapters/src/conformance.ts):\n` +
      drift.map((d) => `- ${d}`).join('\n') +
      `${(check.drift?.length ?? 0) > drift.length ? `\n- … ${check.drift!.length - drift.length} more` : ''}\n\n` +
      `Runs keep working as far as the adapters cope, but tests against the mocks no longer prove it. Re-record the ` +
      `fixtures in packages/agent-adapters/test/fixtures/${change.name} (the conformance test fails on drift), ` +
      `then update the adapter and the mock (testkit/${change.name}.mjs) to the new format. ` +
      `\`vibem tool rollback ${change.name} --node ${node.name}\` returns to the previous version meanwhile.`,
  });
  return created;
}

export interface ToolUpdateDeps {
  nodes: Pick<NodeService, 'load' | 'tools' | 'changeTool'>;
  registry: ToolRegistry;
  repos: Repos;
  events?: EventBus;
  /** The updates digest (VM-486): successful automatic updates are summarised there. */
  digest?: Pick<UpdateDigest, 'applied'>;
}

/** Outcome per tool of one check. */
type Outcome =
  'up_to_date' | 'updated' | 'failed' | 'notified' | 'already_notified' | 'manual' | 'not_installed' | 'error';

/** The `tool_update` job: params `{node_id}`. */
export function toolUpdateRunner(deps: ToolUpdateDeps): JobRunner {
  return async ({ params, log, progress, signal }) => {
    const node = deps.nodes.load(String(params.node_id));
    const policy = toolsConfig(deps.repos).policy;
    const listed = (await deps.nodes.tools(node.id)).tools;
    const results: Record<
      string,
      {
        outcome: Outcome;
        current: string | null;
        latest: string | null;
        error?: string;
        conformance?: string;
        /** The version an `updated` tool had before (task VM-489). */
        previous?: string | null;
      }
    > = {};
    const names = Object.keys(TOOL_CATALOG) as (keyof typeof TOOL_CATALOG)[];
    // "Update all" of the updates digest (VM-486): offered (`notify`) versions are installed like `auto`.
    const apply = params.apply === true;
    const updated: string[] = [];
    const failures: string[] = [];
    // The per-version failure items of earlier versions are replaced by the per-node one (task VM-488).
    retireToolItems(deps.repos, deps.events, node.id);
    for (const [i, name] of names.entries()) {
      signal.throwIfAborted();
      progress(Math.round((i / names.length) * 100), name);
      const current = listed.find((t) => t.name === name)?.current ?? null;
      const configured = policy[name] ?? 'notify';
      const mode = apply && configured === 'notify' ? 'auto' : configured;
      const record = (outcome: Outcome, latest: string | null, error?: string) => {
        results[name] = { outcome, current, latest, ...(error ? { error } : {}) };
        log(
          `${name}: ${outcome}${latest ? ` (current ${current ?? 'none'}, latest ${latest})` : ''}${error ? `: ${error}` : ''}`,
        );
      };
      if (mode === 'manual') {
        record('manual', null);
        continue;
      }
      if (current === null) {
        record('not_installed', null);
        continue;
      }
      let latest: string;
      try {
        latest = await deps.registry.latest(TOOL_CATALOG[name].package);
      } catch (err) {
        record('error', null, (err as Error).message);
        continue;
      }
      // Offers and failure notices the node's current version made obsolete (task 286).
      resolveToolOffers(deps.repos, deps.events, node, name, current);
      if (latest === current) {
        record('up_to_date', latest);
        continue;
      }
      if (mode === 'notify') {
        // A line of the updates digest (it follows this job's result when the job finishes); older per-version
        // offers from before VM-486 are resolved.
        record('notified', latest);
        resolveToolOffers(deps.repos, deps.events, node, name, current, latest);
        continue;
      }
      try {
        const change = await deps.nodes.changeTool(
          node.id,
          name,
          'update',
          { version: latest },
          'system',
          pinnedVersions(deps.repos, name),
          conformanceEnabled(deps.repos),
        );
        results[name] = { outcome: 'updated', current: latest, latest, previous: current };
        log(`${name}: updated ${current} → ${latest}`);
        updated.push(`${name} ${current} → ${latest}`);
        if (change.conformance) {
          results[name].conformance = change.conformance.status;
          log(
            `${name}: conformance ${change.conformance.status}${change.conformance.reason ? ` (${change.conformance.reason})` : ''}`,
          );
          reportConformance(deps.repos, deps.events, node, change);
        }
        resolveToolOffers(deps.repos, deps.events, node, name, latest);
      } catch (err) {
        const message = (err as Error).message;
        record('failed', latest, message);
        failures.push(`${name} ${latest} (kept ${current}): ${message.slice(0, 500)}`);
      }
    }
    reportFailures(deps, node, failures);
    progress(100, 'done');
    try {
      deps.digest?.applied(node, updated);
    } catch (err) {
      log(`summary of the updates failed: ${(err as Error).message}`);
    }
    return { node_id: node.id, tools: results } as unknown as JsonObject;
  };
}

/**
 * Resolves the open tool inbox items of one tool on one node that no longer apply (task 286): "available" offers and
 * "failed" notices of a version the node's current reached or passed, and — with `supersededBy` — older offers a
 * newer version replaces. Called by the update job and after manual updates/rollbacks.
 */
export function resolveToolOffers(
  repos: Pick<Repositories, 'inbox'>,
  events: EventBus | undefined,
  node: Pick<Node, 'id' | 'name'>,
  name: string,
  current: string | null,
  supersededBy?: string,
): number {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const offer = new RegExp(
    `^Tool update(?: failed)?: ${esc(name)} (\\S+) (?:is available on|on) ${esc(node.name)} \\((?:running|kept) `,
  );
  let resolved = 0;
  for (const item of repos.inbox.list({ status: 'open' })) {
    const version = offer.exec(item.title)?.[1];
    if (!version) continue;
    const reached = current !== null && compareVersions(version, current) <= 0;
    const replaced =
      supersededBy !== undefined &&
      item.title.startsWith('Tool update: ') &&
      compareVersions(version, supersededBy) < 0;
    if (!reached && !replaced) continue;
    const updated = repos.inbox.update(item.id, { status: 'resolved' });
    if (!updated) continue;
    resolved++;
    events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      node_id: node.id,
      summary: `${item.title} (${reached ? `${name} ${current} is installed` : `replaced by ${supersededBy}`})`,
      data: updated as unknown as JsonObject,
    });
  }
  return resolved;
}

const failedKey = (nodeId: string) => `tool-update-failed@${nodeId}`;

/**
 * Resolves the per-version failure items of earlier versions (keys `tool-update-failed:<tool>@<version>@<node>`, task
 * VM-488): the per-node item replaces them. Called by every check (one node) and once on start (every node). The
 * per-tool offers (`tool-update:…`) are folded into the updates digest instead (VM-486, `UpdateDigest.foldLegacy`).
 */
export function retireToolItems(
  repos: Pick<Repositories, 'inbox'>,
  events: EventBus | undefined,
  nodeId?: string,
): number {
  let resolved = 0;
  for (const item of repos.inbox.list({ status: 'open', type: 'health' })) {
    if (!(item.dedup_key ?? '').startsWith('tool-update-failed:')) continue;
    if (nodeId && item.node_id !== nodeId) continue;
    const updated = repos.inbox.update(item.id, {
      status: 'resolved',
      context: `${item.context}\n\nReplaced by the node's grouped tool update failure item.`,
    });
    if (!updated) continue;
    resolved++;
    events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      ...(item.node_id ? { node_id: item.node_id } : {}),
      summary: `${item.title} (replaced by the grouped tool update failure item)`,
      data: updated as unknown as JsonObject,
    });
  }
  return resolved;
}

/** Failed updates are the only problem (task VM-488): one health item per node, rewritten by each check. */
function reportFailures(deps: ToolUpdateDeps, node: Node, failures: string[]): void {
  const health = new HealthItems({ repos: deps.repos, events: deps.events });
  const key = failedKey(node.id);
  if (failures.length === 0) {
    health.resolve(key, 'the last tool check updated everything it tried');
    return;
  }
  const title = `Tool updates failed on ${node.name}: ${failures.map((f) => f.split(' ')[0]).join(', ')}`.slice(0, 200);
  const context =
    `The tool check could not update these tools on ${node.name}; the node keeps the old versions:\n` +
    failures.map((f) => `- ${f}`).join('\n') +
    `\n\nRetry one with \`vibem tool update <tool> --node ${node.name}\`, or set \`tools.policy.<tool>: manual\` ` +
    `(\`vibem config set --global\`) to stop automatic updates of it.`;
  const { item, created } = health.raise({ key, node_id: node.id, title, context, urgency: 'normal' });
  if (!created && (item.title !== title || item.context !== context) && item.status === 'open') {
    deps.repos.inbox.update(item.id, { title, context });
  }
}

export interface ToolUpdateSchedulerOptions {
  jobs: Pick<JobService, 'enqueue'>;
  nodes: Pick<NodeService, 'connectedNodes' | 'protocolOf'>;
  repos: Pick<Repositories, 'config' | 'jobs'>;
  now?: () => number;
  tickMs?: number;
}

/** Queues `tool_update` jobs for connected nodes whose last check is older than the interval. */
export class ToolUpdateScheduler {
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(private readonly opts: ToolUpdateSchedulerOptions) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? TOOL_UPDATE_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass; returns the jobs it queued. */
  tick(): Job[] {
    let intervalMs: number;
    try {
      intervalMs = toolsConfig(this.opts.repos).check_interval_hours * 3_600_000;
    } catch {
      return []; // invalid global config: the config API reports it
    }
    const jobs = this.opts.repos.jobs.list({ kind: TOOL_UPDATE_JOB });
    const queued: Job[] = [];
    for (const node of this.opts.nodes.connectedNodes()) {
      if ((this.opts.nodes.protocolOf(node.id) ?? 0) < TOOLS_PROTOCOL) continue;
      // A run's test machine joined as a node (VM-667): no update checks, no items.
      if (isTestNode(node)) continue;
      const last = jobs
        .filter((j) => j.node_id === node.id)
        .map((j) => Date.parse(j.created_at))
        .reduce((a, b) => Math.max(a, b), 0);
      if (this.now() - last < intervalMs) continue;
      const { job, created } = this.opts.jobs.enqueue(toolUpdateJob(node.id, 'system'), { reuseActive: true });
      if (created) queued.push(job);
    }
    return queued;
  }
}

/** The job input of a check of one node. */
export function toolUpdateJob(nodeId: string, createdBy: string, opts: { apply?: boolean } = {}) {
  return {
    kind: TOOL_UPDATE_JOB,
    scope: 'node' as const,
    node_id: nodeId,
    runs_on: 'master' as const,
    params: opts.apply ? { node_id: nodeId, apply: true } : { node_id: nodeId },
    max_attempts: 1,
    created_by: createdBy,
  };
}
