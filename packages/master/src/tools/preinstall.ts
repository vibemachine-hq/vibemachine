/**
 * Master-level tool preinstall list (decision 45, task 266): global config `tools.preinstall` (chosen at owner setup:
 * `recommended` = the catalog's pre-selected tools, `none`, or a list) minus `tools.exclude.<node name>`. Nodes are
 * never asked: when a node connects and whenever the list changes, the master queues one `tool_preinstall` job per
 * connected node of protocol ≥ 8; the job installs every listed tool the node does not have yet (registry latest, or
 * the global pin) through `tools.update` and records the versions in its result. Failures open one `health` item per
 * tool and node; failures of a node-level cause (no run image, no Docker, no disk, the same error for several tools)
 * one item per node instead (task VM-326). Tools not on the list are still installed on first use (task 259).
 * A node without a run image yet (a fresh node: its helper containers start on the image its runs resolved, VM-314,
 * else on its own `vibemachine-run:latest`, which a foreign-arch node does not have) defers the pass quietly — no
 * item: the job goes back to `queued` (progress `deferred: …`, never `succeeded`, VM-1851) and tries again with a
 * growing delay ({@link PREINSTALL_DEFER_MS}), at once when the node connects again or one of its runs ended (task
 * VM-666), so it runs when the node's run image arrives.
 */
import { cacheEnvOf, CATALOG_SEED, RECOMMENDED_CATALOG, TOOL_CATALOG, type CatalogEntry } from '@vibem/node';
import {
  isTestNode,
  JOB_TERMINAL,
  NIX_ENTRY_PREFIX,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type EventEnvelope,
  type JsonObject,
  type Node,
  type NodeTools,
  type ToolCatalog,
  type ToolCatalogCustom,
  pinsOfKind,
} from '@vibem/shared';
import type { ConfigService } from '../config/index.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { JobDeferred, type JobRunner, type JobService } from '../jobs/index.js';
import type { NodeService } from '../nodes/index.js';
import { TOOLS_PROTOCOL } from '../nodes/service.js';
import { HealthItems, toolInstallKey } from '../inbox/health.js';
import { conformanceEnabled, pinnedVersions, reportConformance } from './updates.js';

export const TOOL_PREINSTALL_JOB = 'tool_preinstall';

/** `--tools` of master setup: `recommended`, `none` or a list of catalog names (array or comma-separated). */
export type ToolsChoice = 'recommended' | 'none' | readonly string[];

/** Seed entries plus the owner's `tools.custom` ones (task 296). */
export function catalogEntries(custom: Config['tools']['custom'] = {}): CatalogEntry[] {
  const seeded = new Set(CATALOG_SEED.map((e) => e.name));
  return [
    ...CATALOG_SEED,
    ...Object.entries(custom)
      .filter(([name]) => !seeded.has(name))
      .map(([name, c]): CatalogEntry => ({
        name,
        category: c.category as CatalogEntry['category'],
        description: c.description,
        source: 'nix',
        attr: c.attr,
        size_mb: c.size_mb ?? 0,
        licence: c.licence ?? 'unknown',
        recommended: false,
        ...(c.smoke ? { smoke: c.smoke } : {}),
        custom: true,
      })),
  ];
}

/** Resolves a setup choice to the list stored in `tools.preinstall`; throws on unknown tool names. */
export function preinstallList(choice: ToolsChoice | string, custom: Config['tools']['custom'] = {}): string[] {
  const list =
    choice === 'recommended'
      ? [...RECOMMENDED_CATALOG]
      : choice === 'none'
        ? []
        : (typeof choice === 'string' ? choice.split(',') : [...choice]).map((t) => t.trim()).filter(Boolean);
  const names = new Set(catalogEntries(custom).map((e) => e.name));
  const unknown = list.filter((t) => !names.has(t));
  if (unknown.length) {
    throw new Error(`unknown tool(s) ${unknown.join(', ')} (vibem tool catalog lists them; or recommended | none)`);
  }
  return [...new Set(list)];
}

/**
 * The nixpkgs attributes of tool-list entries (SPEC §17.32.1, task VM-872): `nix:<attr>` entries and catalog names
 * with a `nix` source; other entries (npm tools, MCP servers, unknown names) have none.
 */
export function entryNixAttrs(entries: readonly string[], custom: Config['tools']['custom'] = {}): string[] {
  const byName = new Map(catalogEntries(custom).map((e) => [e.name, e]));
  const attrs = entries.map((t) => {
    if (t.startsWith(NIX_ENTRY_PREFIX)) return t.slice(NIX_ENTRY_PREFIX.length);
    const e = byName.get(t);
    return e?.source === 'nix' && e.attr ? e.attr : null;
  });
  return [...new Set(attrs.filter((a): a is string => a !== null))];
}

/**
 * What a run installs on its node before it starts for the entries of a project's `tools.project` (SPEC §17.32.1,
 * VM-896): `tool` entries (node tools of TOOL_CATALOG) join `run.start.needs` like `tools.require`, `mcp` entries name
 * MCP catalog servers for `run.start.mcp_installs`. `nix` entries come with the project's profile, `image` entries
 * are in the run image; unknown names are skipped (the config API validates names).
 */
export function entryRunInstalls(
  entries: readonly string[],
  custom: Config['tools']['custom'] = {},
): { tools: string[]; mcp: string[] } {
  const byName = new Map(catalogEntries(custom).map((e) => [e.name, e]));
  const tools = new Set<string>();
  const mcp = new Set<string>();
  for (const name of entries) {
    if (name.startsWith(NIX_ENTRY_PREFIX)) continue;
    const e = byName.get(name);
    if (e?.source === 'tool' && name in TOOL_CATALOG) tools.add(name);
    else if (e?.source === 'mcp' && e.package) mcp.add(e.package);
  }
  return { tools: [...tools], mcp: [...mcp] };
}

/** The `nix` entries of the preinstall list for a node (minus its exclusions): attrs for its shared profile. */
export function preinstallNixAttrs(repos: Pick<Repositories, 'config'>, node?: Pick<Node, 'name'>): string[] {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  const tools = resolveConfig(global ? { global } : {}).config.tools;
  const excluded = new Set(node ? (tools.exclude[node.name] ?? []) : []);
  return entryNixAttrs(
    tools.preinstall.filter((t) => !excluded.has(t)),
    tools.custom,
  );
}

type Repos = Pick<Repositories, 'config' | 'inbox' | 'projects'>;

/** The effective global `tools` config. */
function resolvedTools(repos: Pick<Repositories, 'config'>): Config['tools'] {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  return resolveConfig(global ? { global } : {}).config.tools;
}

/** The tools `node` should have: `tools.preinstall` minus `tools.exclude[node.name]`. */
export function wantedTools(repos: Pick<Repositories, 'config'>, node: Pick<Node, 'name'>): string[] {
  const tools = resolvedTools(repos);
  const excluded = new Set(tools.exclude[node.name] ?? []);
  return tools.preinstall.filter((t) => !excluded.has(t));
}

/** `GET /tools/catalog`: the catalog (seed + custom, task 296) with the preinstall flags. */
export function toolCatalog(repos: Pick<Repositories, 'config'>): ToolCatalog {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  const tools = resolveConfig(global ? { global } : {}).config.tools;
  return {
    tools: catalogEntries(tools.custom).map((e) => ({
      name: e.name,
      category: e.category,
      description: e.description,
      source: e.source,
      package: e.attr ?? e.package ?? e.name,
      size_mb: e.size_mb,
      licence: e.licence,
      recommended: e.recommended,
      smoke: e.smoke ?? null,
      login: e.login === true,
      unavailable: [...(e.unavailable ?? [])],
      custom: e.custom === true,
      preinstall: tools.preinstall.includes(e.name),
      cache_env: cacheEnvOf(e),
    })),
    preinstall: [...tools.preinstall],
    exclude: Object.fromEntries(Object.entries(tools.exclude).map(([k, v]) => [k, [...v]])),
  };
}

export interface ToolPreinstallDeps {
  nodes: Pick<NodeService, 'load' | 'tools' | 'changeTool'>;
  repos: Repos;
  events?: EventBus;
  /** Installs an MCP catalog server on the node (`mcp` catalog entries, task 296); without it they are skipped. */
  mcpInstall?: (nodeId: string, name: string) => Promise<{ version: string; installed: boolean }>;
  /**
   * Nodes whose pass was deferred for a missing run image (task VM-666), shared with {@link ToolPreinstallTrigger}:
   * their next ended run queues the pass again.
   */
  deferred?: Set<string>;
}

/** Delay before a deferred pass tries again (VM-1851): doubles per deferral in a row, up to the cap. */
export const PREINSTALL_DEFER_MS = { base: 60_000, max: 15 * 60_000 };

/** A helper container of the pass could not start: the node has no run image yet (task VM-666). */
const NO_RUN_IMAGE = /no such image/i;

/** `packages` = a `nix` entry, installed by the node's package_sync into the shared profile (task 296). */
type Outcome = 'present' | 'installed' | 'failed' | 'unknown' | 'packages' | 'deferred';

/** The `tool_preinstall` job: params `{node_id}`. */
export function toolPreinstallRunner(deps: ToolPreinstallDeps): JobRunner {
  return async (ctx) => {
    const { params, log, progress, signal } = ctx;
    const node = deps.nodes.load(String(params.node_id));
    const wanted = wantedTools(deps.repos, node);
    const global = deps.repos.config.get()?.data as ConfigOverrides | undefined;
    const entries = new Map(
      catalogEntries(resolveConfig(global ? { global } : {}).config.tools.custom).map((e) => [e.name, e]),
    );
    const listed = (await deps.nodes.tools(node.id)).tools;
    const results: Record<string, { outcome: Outcome; version: string | null; error?: string }> = {};
    const failures: Failure[] = [];
    // Set when a helper container found no run image (VM-666): the rest of the pass waits for the node's next run.
    let noImage: string | null = null;
    const deferRest = (from: number) => {
      for (const rest of wanted.slice(from)) results[rest] ??= { outcome: 'deferred', version: null };
    };
    for (const [i, name] of wanted.entries()) {
      signal.throwIfAborted();
      if (noImage) {
        deferRest(i);
        break;
      }
      progress(Math.round((i / Math.max(wanted.length, 1)) * 100), name);
      const current = listed.find((t) => t.name === name)?.current ?? null;
      const entry = entries.get(name);
      if (name.startsWith(NIX_ENTRY_PREFIX)) {
        results[name] = { outcome: 'packages', version: null };
        log(`${name}: via the shared package profile (package_sync)`);
        continue;
      }
      if (entry?.source === 'nix') {
        results[name] = { outcome: 'packages', version: null };
        log(`${name}: nixpkgs ${entry.attr} via the shared package profile (package_sync)`);
        continue;
      }
      if (entry?.source === 'image') {
        results[name] = { outcome: 'present', version: null };
        log(`${name}: part of the run image, nothing to install`);
        continue;
      }
      if (entry?.source === 'mcp') {
        if (!deps.mcpInstall) {
          results[name] = { outcome: 'unknown', version: null };
          continue;
        }
        try {
          const r = await deps.mcpInstall(node.id, entry.package!);
          results[name] = { outcome: r.installed ? 'installed' : 'present', version: r.version };
          log(`${name}: ${r.installed ? 'installed' : 'already installed'} ${r.version}`);
        } catch (err) {
          const message = (err as Error).message;
          if (NO_RUN_IMAGE.test(message)) {
            noImage = message;
            results[name] = { outcome: 'deferred', version: null };
            continue;
          }
          results[name] = { outcome: 'failed', version: null, error: message.slice(0, 1500) };
          log(`${name}: failed: ${message}`);
          failures.push({ name, message });
        }
        continue;
      }
      if (!(name in TOOL_CATALOG)) {
        results[name] = { outcome: 'unknown', version: null };
        log(`${name}: not in the tool catalog, skipped`);
        continue;
      }
      if (current) {
        results[name] = { outcome: 'present', version: current };
        log(`${name}: ${current} already installed`);
        continue;
      }
      // The global pin (if any) instead of the latest: projects without their own pin run that version anyway.
      const pin = pinsOfKind(resolveConfig(global ? { global } : {}).config.tools.pins, 'version')[name];
      log(`${name}: installing ${pin ?? 'the latest version'}…`);
      try {
        const change = await deps.nodes.changeTool(
          node.id,
          name,
          'update',
          pin ? { version: pin } : {},
          'system',
          pinnedVersions(deps.repos, name),
          conformanceEnabled(deps.repos),
        );
        results[name] = { outcome: 'installed', version: change.current };
        log(`${name}: installed ${change.current ?? '?'}`);
        if (change.conformance) {
          log(`${name}: conformance ${change.conformance.status}`);
          reportConformance(deps.repos, deps.events, node, change);
        }
      } catch (err) {
        const message = (err as Error).message;
        if (NO_RUN_IMAGE.test(message)) {
          noImage = message;
          results[name] = { outcome: 'deferred', version: null };
          continue;
        }
        results[name] = { outcome: 'failed', version: null, error: message.slice(0, 1500) };
        log(`${name}: failed: ${message}`);
        failures.push({ name, message });
      }
    }
    // Deferrals in a row so far (VM-1851): the previous attempt's result carries the count.
    const before = (ctx.job.result as { deferrals?: unknown } | null)?.deferrals;
    const deferrals = noImage ? (typeof before === 'number' ? before : 0) + 1 : 0;
    const retryInMs = Math.min(PREINSTALL_DEFER_MS.max, PREINSTALL_DEFER_MS.base * 2 ** (deferrals - 1));
    if (noImage) {
      // Not the owner's to fix (VM-666): the run image arrives (installer pull, settings, a run resolving the master's,
      // VM-298/314), then the pass runs again.
      deps.deferred?.add(node.id);
      log(
        `deferred: ${node.name} has no run image yet (${noImage.slice(0, 300)}); the pass tries again in ` +
          `${Math.round(retryInMs / 1000)} s, or when the node connects again or one of its runs ended. Runs install ` +
          'missing tools on first use.',
      );
    } else {
      deps.deferred?.delete(node.id);
    }
    reportFailures(deps, node, failures);
    for (const [name, r] of Object.entries(results)) {
      if (r.outcome === 'installed' || r.outcome === 'present') resolveFailed(deps, node, name);
    }
    const result = {
      node_id: node.id,
      tools: results,
      ...(noImage ? { deferred: 'no run image yet', deferrals } : {}),
    } as unknown as JsonObject;
    // Queued again, not succeeded (VM-1851): nothing else would run the pass once the image is there.
    if (noImage) throw new JobDeferred(`${node.name} has no run image yet`, retryInMs, result);
    progress(100, 'done');
    return result;
  };
}

const failedTitle = (name: string, node: Node) => `Tool preinstall failed: ${name} on ${node.name}`;

/** Key of a node's "tool preinstall failed" health item (task VM-166). */
export const preinstallKey = (name: string, nodeId: string) => `tool-preinstall:${name}@${nodeId}`;

/**
 * A later pass installed (or found) the tool: its open failure item is resolved (task 465), and so is a failed
 * install on first use of a run (task 259) — the tool is there now.
 */
function resolveFailed(deps: ToolPreinstallDeps, node: Node, name: string): void {
  const health = new HealthItems({ repos: deps.repos, events: deps.events });
  health.resolve(toolInstallKey(name, node.id), `the preinstall installed ${name}`);
  if (health.resolve(preinstallKey(name, node.id), 'a later preinstall succeeded')) return;
  // Items from before VM-166 (type node, no key).
  const title = failedTitle(name, node);
  for (const item of deps.repos.inbox.list({ status: 'open' }).filter((i) => i.title === title)) {
    const updated = deps.repos.inbox.update(item.id, { status: 'resolved' }) ?? item;
    deps.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      node_id: node.id,
      summary: `${title} (a later preinstall succeeded)`,
      data: updated as unknown as JsonObject,
    });
  }
}

interface Failure {
  name: string;
  message: string;
}

/**
 * Failures that are the node's, not a tool's (task VM-326): every tool fails alike, so the owner gets one item naming
 * the cause instead of one per tool.
 */
const NODE_CAUSES: { test: RegExp; cause: string; fix: string }[] = [
  {
    test: /cannot connect to the docker daemon|docker\.sock|docker (?:daemon )?(?:is )?(?:not running|unavailable)/i,
    cause: 'Docker is unavailable on the node',
    fix: 'Start Docker on the node (or give the node access to its socket).',
  },
  {
    test: /ENOSPC|no space left on device/i,
    cause: 'the node is out of disk space',
    fix: 'Free disk space on the node (node page › Resources › Free disk space, or `vibem node gc <node> --apply`).',
  },
  {
    test: /node disconnected|not connected|node is offline/i,
    cause: 'the node went offline during the pass',
    fix: 'The next pass runs when the node connects again.',
  },
];

/** Key of a node's single "tool preinstall failed for a node-level cause" item (task VM-326). */
export const preinstallNodeKey = (nodeId: string) => `tool-preinstall-node:${nodeId}`;

/**
 * The pass's failures: those with a node-level cause — a known one, or the same error for several tools — go into one
 * node item; the rest get an item per tool. A pass without a node-level failure resolves the node item.
 */
function reportFailures(deps: ToolPreinstallDeps, node: Node, failures: Failure[]): void {
  const causeOf = (f: Failure) => {
    const known = NODE_CAUSES.find((c) => c.test.test(f.message));
    return known ? `${known.cause}: ${f.message.slice(0, 300)}` : null;
  };
  // The same error for several tools (the tool name taken out) is a shared cause too.
  const same = new Map<string, number>();
  const plain = (f: Failure) => f.message.split(f.name).join('<tool>');
  for (const f of failures) same.set(plain(f), (same.get(plain(f)) ?? 0) + 1);
  const grouped = new Map<string, string[]>();
  const single: Failure[] = [];
  for (const f of failures) {
    const cause = causeOf(f) ?? ((same.get(plain(f)) ?? 0) > 1 ? plain(f).slice(0, 300) : null);
    if (cause === null) single.push(f);
    else grouped.set(cause, [...(grouped.get(cause) ?? []), f.name]);
  }
  for (const f of single) failed(deps, node, f.name, f.message);
  const health = new HealthItems({ repos: deps.repos, events: deps.events });
  const key = preinstallNodeKey(node.id);
  if (grouped.size === 0) {
    health.resolve(key, 'a later preinstall pass had no node-level failure');
    return;
  }
  const fixes = [
    ...new Set(
      [...grouped.keys()].map(
        (cause) => NODE_CAUSES.find((c) => cause.startsWith(c.cause))?.fix ?? 'Fix the cause on the node.',
      ),
    ),
  ];
  const tools = [...grouped.values()].flat();
  const main = NODE_CAUSES.find((c) => [...grouped.keys()].some((k) => k.startsWith(c.cause)))?.cause;
  health.raise({
    key,
    node_id: node.id,
    title: `Tool preinstall failed on ${node.name}: ${main ?? `${tools.length} tools, one cause`}`,
    context:
      `Installing the master's preinstall list (config \`tools.preinstall\`) on ${node.name} failed for a cause of the ` +
      `node, not of the tools:\n\n${[...grouped].map(([cause, names]) => `- ${cause}\n  tools: ${names.join(', ')}`).join('\n')}` +
      `\n\nFix: ${fixes.join(' ')} Runs still install a tool on first use.\n\nThis item resolves itself when a ` +
      'later preinstall pass has no node-level failure.',
  });
}

function failed(deps: ToolPreinstallDeps, node: Node, name: string, why: string): void {
  const title = failedTitle(name, node);
  if (deps.repos.inbox.list({ status: 'open' }).some((i) => i.title === title)) return;
  new HealthItems({ repos: deps.repos, events: deps.events }).raise({
    key: preinstallKey(name, node.id),
    node_id: node.id,
    title,
    context:
      `Installing ${name} from the master's preinstall list (config \`tools.preinstall\`) on ${node.name} failed: ` +
      `${why.slice(0, 1500)}. Retry with \`vibem tool update ${name} --node ${node.name}\`, or exclude it for this ` +
      `node with \`tools.exclude.${node.name}\` (\`vibem config set --global\`). Runs still install it on first use.` +
      '\n\nThis item resolves itself when a later preinstall pass installs it.',
  });
}

/**
 * Why `node` lacks tools of the list (VM-2709): the failures of its last pass, for `GET /nodes/:id/tools`. None while a
 * pass is queued or running (they are being installed), and none for a tool that is there by now. A pass that ended
 * without a result (the node went offline, a cancel) stands for every listed tool the node lacks.
 */
export function preinstallFailures(
  repos: Pick<Repositories, 'config' | 'jobs'>,
  node: Pick<Node, 'id' | 'name'>,
  installed: NodeTools['tools'],
): NonNullable<NodeTools['failures']> {
  const [job] = repos.jobs.list({ kind: TOOL_PREINSTALL_JOB, node_id: node.id, limit: 1 });
  if (!job || !JOB_TERMINAL.includes(job.status)) return [];
  const there = new Set(installed.filter((t) => t.current).map((t) => t.name));
  const custom = resolvedTools(repos).custom;
  const sources = new Map(catalogEntries(custom).map((e) => [e.name, e.source]));
  const results = (job.result as { tools?: Record<string, { outcome?: string; error?: string }> } | null)?.tools;
  const stopped =
    job.status === 'cancelled' ? 'the install job was cancelled' : (job.error ?? 'the install job failed');
  return wantedTools(repos, node).flatMap((name) => {
    const source = sources.get(name);
    if (there.has(name) || (source !== 'tool' && source !== 'mcp')) return [];
    const r = results?.[name];
    if (r ? r.outcome !== 'failed' : results || job.status === 'succeeded') return [];
    return [{ name, error: (r?.error ?? stopped).slice(0, 1500), at: job.ended_at }];
  });
}

/** The job input of a preinstall pass on one node. */
export function toolPreinstallJob(nodeId: string, createdBy: string) {
  return {
    kind: TOOL_PREINSTALL_JOB,
    scope: 'node' as const,
    node_id: nodeId,
    runs_on: 'master' as const,
    params: { node_id: nodeId },
    max_attempts: 1,
    created_by: createdBy,
  };
}

export interface ToolPreinstallTriggerOptions {
  jobs: Pick<JobService, 'enqueue'>;
  nodes: Pick<NodeService, 'connectedNodes' | 'protocolOf' | 'load'>;
  repos: Pick<Repositories, 'config'>;
  /** Nodes whose pass waits for a run image (task VM-666; shared with the runner). */
  deferred?: Set<string>;
}

/** Queues preinstall jobs: on node connect ({@link onConnected}) and on changes of the list ({@link onEvent}). */
export class ToolPreinstallTrigger {
  constructor(private readonly opts: ToolPreinstallTriggerOptions) {}

  /** A node said hello: queue a pass when it has anything to install from the list. */
  onConnected(nodeId: string): void {
    if ((this.opts.nodes.protocolOf(nodeId) ?? 0) < TOOLS_PROTOCOL) return;
    let wanted: string[];
    try {
      const node = this.opts.nodes.load(nodeId);
      // A run's test machine joined as a node (VM-667) is a fixture: nothing is installed on it ahead of time.
      if (isTestNode(node)) return;
      wanted = wantedTools(this.opts.repos, node);
    } catch {
      return; // invalid global config: the config API reports it
    }
    // Only a queued pass is reused: a running one may have read the list before this change. A deferred one waiting
    // for its next try runs now (VM-1851): the node (re)connected or a run of it ended, its run image may be there.
    if (wanted.length) {
      this.opts.jobs.enqueue(toolPreinstallJob(nodeId, 'system'), { reuseQueued: true, wake: true });
    }
  }

  /** `config.changed` of `tools.preinstall` / `tools.exclude` in the global layer: every connected node. */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    // A run ended on a node whose pass was deferred for a missing run image (VM-666): the run resolved one, try again.
    if (event.type === 'run.ended') {
      const nodeId = (event.data as { run?: { node_id?: unknown } }).run?.node_id;
      if (typeof nodeId !== 'string' || !this.opts.deferred?.delete(nodeId)) return;
      if (this.opts.nodes.connectedNodes().some((n) => n.id === nodeId)) this.onConnected(nodeId);
      else this.opts.deferred.add(nodeId);
      return;
    }
    if (event.type !== 'config.changed') return;
    const data = event.data as { layer?: unknown; paths?: unknown };
    const paths = Array.isArray(data.paths) ? (data.paths as unknown[]) : [];
    const relevant = paths.some(
      (p) => typeof p === 'string' && /^tools(\.(preinstall|exclude|custom)(\.|$)|$)/.test(p),
    );
    if (data.layer !== 'global' || !relevant) return;
    for (const node of this.opts.nodes.connectedNodes()) this.onConnected(node.id);
  }
}

/** `POST /tools/catalog/custom` (task 296): add or replace an owner entry (config `tools.custom`). */
export function addCustomEntry(
  config: Pick<ConfigService, 'patchGlobal'>,
  repos: Pick<Repositories, 'config'>,
  entry: ToolCatalogCustom,
  actor: string,
): ToolCatalog {
  if (CATALOG_SEED.some((e) => e.name === entry.name)) {
    throw HttpError.conflict(`${entry.name} is a seed catalog entry; pick another name`);
  }
  const { name, ...rest } = entry;
  // A replaced entry keeps nothing of the old one: the patch merges, so what is left out is removed (VM-2844).
  const cleared = { smoke: null, size_mb: null, licence: null };
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  const known = global?.tools?.custom?.[name] !== undefined;
  config.patchGlobal(
    {
      tools: { custom: { [name]: { category: 'custom', ...(known ? cleared : {}), ...rest } } },
    } as unknown as JsonObject,
    actor,
  );
  return toolCatalog(repos);
}

/** `DELETE /tools/catalog/custom/:name`: removes the entry and drops it from `tools.preinstall`. */
export function removeCustomEntry(
  config: Pick<ConfigService, 'patchGlobal'>,
  repos: Pick<Repositories, 'config'>,
  name: string,
  actor: string,
): ToolCatalog {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  const tools = resolveConfig(global ? { global } : {}).config.tools;
  if (!tools.custom[name]) throw HttpError.notFound(`no custom catalog entry ${name}`);
  config.patchGlobal(
    {
      tools: {
        custom: { [name]: null },
        ...(tools.preinstall.includes(name) ? { preinstall: tools.preinstall.filter((t) => t !== name) } : {}),
      },
    } as unknown as JsonObject,
    actor,
  );
  return toolCatalog(repos);
}
