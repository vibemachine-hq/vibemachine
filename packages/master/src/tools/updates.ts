/**
 * Scheduled tool updates (SPEC §17.30, task 279). Every `tools.check_interval_hours` (global config) the master queues
 * one `tool_update` job per connected node of protocol ≥ 8; the job compares each catalog tool's `current` on the node
 * with the registry's latest version and acts on the tool's policy:
 * - `auto`: installs it on the node (`tools.update`: install, smoke test, switch; sessions keep their version);
 * - `notify`: listed in the one open "Tool updates available" `node` item (task VM-488), with Update all;
 * - `manual`: nothing (the owner runs `vibem tool update`).
 * An available update is information, never a health problem (task VM-488): the updates of one check pass (every node
 * of one scheduler tick) are reported in **one** low `node` info item that resolves on its own; only failed updates
 * are a problem — one `health` item per node listing what failed (old versions kept), resolved by the next pass without
 * failures. Tools that are not installed on the node are left to their first use (task 259).
 *
 * With `tools.conformance: on` (default) every update asks the node for the format-drift check of the new claude/codex
 * version (task 217, SPEC §17.31); drift opens one `node` inbox item per tool, version and node
 * ({@link reportConformance}).
 */
import { compareVersions, TOOL_CATALOG, type ToolRegistry } from '@vibem/node';
import {
  resolveConfig,
  type ConfigOverrides,
  type InboxItem,
  type Job,
  type JsonObject,
  type Node,
  type NodeToolChange,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import type { NodeService } from '../nodes/index.js';
import { TOOLS_PROTOCOL } from '../nodes/service.js';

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
      const pin = resolveConfig({
        ...(global ? { global } : {}),
        project: project.config_overrides as ConfigOverrides,
      }).config.tools.pins[name];
      if (pin) out.add(pin);
    } catch {
      // an invalid project config pins nothing
    }
  }
  try {
    const pin = resolveConfig(global ? { global } : {}).config.tools.pins[name];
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
}

/** Outcome per tool of one check. */
type Outcome = 'up_to_date' | 'updated' | 'failed' | 'notified' | 'manual' | 'not_installed' | 'error';

/** The `tool_update` job: params `{node_id}`. */
export function toolUpdateRunner(deps: ToolUpdateDeps): JobRunner {
  return async ({ params, log, progress, signal }) => {
    const node = deps.nodes.load(String(params.node_id));
    const policy = toolsConfig(deps.repos).policy;
    // The owner's "Update all" (task VM-488): `notify` tools are installed like `auto` ones in this pass.
    const updateAll = params.update_all === true;
    const pass = typeof params.pass === 'string' ? params.pass : null;
    // The per-tool offers and failure items of earlier versions are replaced by the grouped items (task VM-488).
    retireToolItems(deps.repos, deps.events, node.id);
    const updated: string[] = [];
    const failures: string[] = [];
    const available: string[] = [];
    const listed = (await deps.nodes.tools(node.id)).tools;
    const results: Record<
      string,
      { outcome: Outcome; current: string | null; latest: string | null; error?: string; conformance?: string }
    > = {};
    const names = Object.keys(TOOL_CATALOG) as (keyof typeof TOOL_CATALOG)[];
    for (const [i, name] of names.entries()) {
      signal.throwIfAborted();
      progress(Math.round((i / names.length) * 100), name);
      const current = listed.find((t) => t.name === name)?.current ?? null;
      const configured = policy[name] ?? 'notify';
      const mode = updateAll && configured === 'notify' ? 'auto' : configured;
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
        available.push(`${name} ${current} → ${latest}`);
        record('notified', latest);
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
        results[name] = { outcome: 'updated', current: latest, latest };
        updated.push(`${name} ${current} → ${latest}`);
        log(`${name}: updated ${current} → ${latest}`);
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
    reportUpdated(deps, node, pass ?? `job:${node.id}:${Date.now()}`, updated);
    reportFailures(deps, node, failures);
    reportAvailable(deps, node, available);
    progress(100, 'done');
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

/** Key of the one open "Tool updates available" item (policy `notify`, task VM-488). */
export const TOOL_UPDATES_AVAILABLE_KEY = 'tool-updates-available';
/** The option of that item that installs every listed update. */
export const UPDATE_ALL_OPTION = 'update_all';
/** Days the "Tools updated" info item stays open before it resolves on its own. */
export const UPDATED_ITEM_DAYS = 3;
const failedKey = (nodeId: string) => `tool-update-failed@${nodeId}`;
const updatedKey = (pass: string) => `tool-updates:${pass}`;
/** One line per node in the grouped items (plain text: the inbox shows contexts as is): `- <node>: <what>`. */
const NODE_LINE = /^- ([^:\s]+): (.*)$/;

function nodeLines(context: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of context.split('\n')) {
    const m = NODE_LINE.exec(line);
    if (m) out.set(m[1]!, m[2]!);
  }
  return out;
}

const linesText = (lines: Map<string, string>) => [...lines].map(([node, what]) => `- ${node}: ${what}`).join('\n');

/** A new item is announced (notifications); rewriting an open one in place is quiet. */
function publishCreated(events: EventBus | undefined, item: InboxItem): void {
  events?.publish({
    type: 'inbox.created',
    actor: 'system',
    ...(item.node_id ? { node_id: item.node_id } : {}),
    summary: item.title,
    data: item as unknown as JsonObject,
  });
}

/**
 * Resolves the per-tool items of earlier versions (task VM-488): "Tool update: X is available" offers (keys
 * `tool-update:…`) and per-version failure items (`tool-update-failed:…`). Called by every check (one node) and once on
 * start (every node); the grouped items replace them.
 */
export function retireToolItems(
  repos: Pick<Repositories, 'inbox'>,
  events: EventBus | undefined,
  nodeId?: string,
): number {
  let resolved = 0;
  for (const item of repos.inbox.list({ status: 'open', type: 'health' })) {
    const key = item.dedup_key ?? '';
    if (!key.startsWith('tool-update:') && !key.startsWith('tool-update-failed:')) continue;
    if (nodeId && item.node_id !== nodeId) continue;
    const updated = repos.inbox.update(item.id, {
      status: 'resolved',
      context: `${item.context}\n\nReplaced by the grouped tool update items: an available update is not a health problem.`,
    });
    if (!updated) continue;
    resolved++;
    events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      ...(item.node_id ? { node_id: item.node_id } : {}),
      summary: `${item.title} (replaced by the grouped tool update items)`,
      data: updated as unknown as JsonObject,
    });
  }
  return resolved;
}

/**
 * The updates of one pass (task VM-488): one low `node` info item per pass, every node of the pass adds its line; it
 * resolves on its own after {@link UPDATED_ITEM_DAYS} days.
 */
function reportUpdated(deps: ToolUpdateDeps, node: Node, pass: string, updated: string[]): void {
  if (updated.length === 0) return;
  const key = updatedKey(pass);
  const existing = deps.repos.inbox.list({ type: 'node' }).find((i) => i.dedup_key === key);
  const lines = existing ? nodeLines(existing.context) : new Map<string, string>();
  lines.set(node.name, updated.join(', '));
  const count = [...lines.values()].reduce((n, l) => n + l.split(', ').length, 0);
  const title = `Tools updated on ${[...lines.keys()].join(', ')}: ${count} update${count === 1 ? '' : 's'}`.slice(
    0,
    200,
  );
  const context =
    `${linesText(lines)}\n\nInstalled and smoke-tested by the scheduled tool check (policy \`auto\`); running ` +
    `sessions keep the version they started with. Nothing to do — this note resolves on its own.`;
  if (existing) {
    deps.repos.inbox.update(existing.id, { title, context });
    return;
  }
  const now = Date.now();
  const item = deps.repos.inbox.create({
    type: 'node',
    node_id: node.id,
    title,
    context,
    urgency: 'low',
    dedup_key: key,
    auto_resolve_after: UPDATED_ITEM_DAYS * 24 * 60,
    auto_resolve_at: new Date(now + UPDATED_ITEM_DAYS * 86_400_000).toISOString(),
    created_by: 'system',
  });
  publishCreated(deps.events, item);
}

/** Failed updates are the only problem (task VM-488): one health item per node, rewritten by each pass. */
function reportFailures(deps: ToolUpdateDeps, node: Node, failures: string[]): void {
  const health = new HealthItems({ repos: deps.repos, events: deps.events });
  const key = failedKey(node.id);
  if (failures.length === 0) {
    health.resolve(key, 'the last tool check updated everything it tried');
    return;
  }
  const title = `Tool updates failed on ${node.name}: ${failures.map((f) => f.split(' ')[0]).join(', ')}`.slice(0, 200);
  const context =
    `The scheduled tool check could not update these tools on ${node.name}; the node keeps the old versions:\n` +
    failures.map((f) => `- ${f}`).join('\n') +
    `\n\nRetry one with \`vibem tool update <tool> --node ${node.name}\`, or set \`tools.policy.<tool>: manual\` ` +
    `(\`vibem config set --global\`) to stop automatic updates of it.`;
  const { item, created } = health.raise({ key, node_id: node.id, title, context, urgency: 'normal' });
  if (!created && (item.title !== title || item.context !== context) && item.status === 'open') {
    deps.repos.inbox.update(item.id, { title, context });
  }
}

/**
 * Policy `notify` (task VM-488): the one open "Tool updates available" `node` item, one line per node; each check
 * rewrites its node's line (none left: the item resolves). Update all installs every listed update.
 */
function reportAvailable(deps: ToolUpdateDeps, node: Node, available: string[]): void {
  const existing = deps.repos.inbox
    .list({ status: 'open', type: 'node' })
    .find((i) => i.dedup_key === TOOL_UPDATES_AVAILABLE_KEY);
  const lines = existing ? nodeLines(existing.context) : new Map<string, string>();
  if (available.length) lines.set(node.name, available.join(', '));
  else lines.delete(node.name);
  if (lines.size === 0) {
    if (!existing) return;
    const item = deps.repos.inbox.update(existing.id, { status: 'resolved' });
    if (item) {
      deps.events?.publish({
        type: 'inbox.resolved',
        actor: 'system',
        summary: `${existing.title} (nothing left to update)`,
        data: item as unknown as JsonObject,
      });
    }
    return;
  }
  const count = [...lines.values()].reduce((n, l) => n + l.split(', ').length, 0);
  const title = `Tool updates available: ${count} on ${[...lines.keys()].join(', ')}`.slice(0, 200);
  const context =
    `${linesText(lines)}\n\nThese tools have the update policy \`notify\`. Update all installs every update ` +
    `listed here (smoke-tested; running sessions keep their version). One tool: \`vibem tool update <tool> --node ` +
    `<node>\`. Set \`tools.policy.<tool>: auto\` (\`vibem config set --global\`) to update automatically.`;
  if (existing) {
    if (existing.title === title && existing.context === context) return;
    deps.repos.inbox.update(existing.id, { title, context });
    return;
  }
  const item = deps.repos.inbox.create({
    type: 'node',
    title,
    context,
    urgency: 'low',
    options: [{ key: UPDATE_ALL_OPTION, label: 'Update all' }],
    dedup_key: TOOL_UPDATES_AVAILABLE_KEY,
    created_by: 'system',
  });
  publishCreated(deps.events, item);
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
    // One pass = the jobs of this tick: their updates share one info item (task VM-488).
    const pass = new Date(this.now()).toISOString();
    for (const node of this.opts.nodes.connectedNodes()) {
      if ((this.opts.nodes.protocolOf(node.id) ?? 0) < TOOLS_PROTOCOL) continue;
      const last = jobs
        .filter((j) => j.node_id === node.id)
        .map((j) => Date.parse(j.created_at))
        .reduce((a, b) => Math.max(a, b), 0);
      if (this.now() - last < intervalMs) continue;
      const { job, created } = this.opts.jobs.enqueue(toolUpdateJob(node.id, 'system', { pass }), {
        reuseActive: true,
      });
      if (created) queued.push(job);
    }
    return queued;
  }
}

/**
 * The job input of a check of one node; `pass` groups the jobs of one scheduler tick, `update_all` installs the
 * `notify` tools too (the owner's Update all, task VM-488).
 */
export function toolUpdateJob(nodeId: string, createdBy: string, opts: { pass?: string; update_all?: boolean } = {}) {
  return {
    kind: TOOL_UPDATE_JOB,
    scope: 'node' as const,
    node_id: nodeId,
    runs_on: 'master' as const,
    params: {
      node_id: nodeId,
      ...(opts.pass ? { pass: opts.pass } : {}),
      ...(opts.update_all ? { update_all: true } : {}),
    },
    max_attempts: 1,
    created_by: createdBy,
  };
}

export interface UpdateAllDeps {
  jobs: Pick<JobService, 'enqueue'>;
  nodes: Pick<NodeService, 'connectedNodes' | 'protocolOf'>;
  repos: Pick<Repositories, 'inbox'>;
  events?: EventBus;
}

/**
 * The owner answered "Update all" on the "Tool updates available" item (task VM-488): one check per connected node
 * that installs the `notify` tools too; the item resolves (the checks list what is still left, if anything).
 * Returns the jobs queued.
 */
export function onUpdateAll(deps: UpdateAllDeps, item: InboxItem): Job[] {
  if (item.dedup_key !== TOOL_UPDATES_AVAILABLE_KEY || item.answer?.option !== UPDATE_ALL_OPTION) return [];
  if (item.answer.by !== 'owner') return [];
  const queued: Job[] = [];
  for (const node of deps.nodes.connectedNodes()) {
    if ((deps.nodes.protocolOf(node.id) ?? 0) < TOOLS_PROTOCOL) continue;
    const { job } = deps.jobs.enqueue(toolUpdateJob(node.id, 'owner', { update_all: true }), { reuseActive: true });
    queued.push(job);
  }
  const resolved = deps.repos.inbox.update(item.id, { status: 'resolved' });
  if (resolved) {
    deps.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      summary: `${item.title} (updating on ${queued.length} node${queued.length === 1 ? '' : 's'})`,
      data: resolved as unknown as JsonObject,
    });
  }
  return queued;
}
