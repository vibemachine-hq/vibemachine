/**
 * Master-level tool preinstall list (decision 45, task 266): global config `tools.preinstall` (chosen at owner setup:
 * `recommended` = the catalog's pre-selected tools, `none`, or a list) minus `tools.exclude.<node name>`. Nodes are
 * never asked: when a node connects and whenever the list changes, the master queues one `tool_preinstall` job per
 * connected node of protocol ≥ 8; the job installs every listed tool the node does not have yet (registry latest, or
 * the global pin) through `tools.update` and records the versions in its result. Failures open one `node` inbox item
 * per tool and node. Tools not on the list are still installed on first use (task 259).
 */
import { RECOMMENDED_TOOLS, TOOL_CATALOG, type ToolSpec } from '@vibem/node';
import {
  resolveConfig,
  type ConfigOverrides,
  type EventEnvelope,
  type JsonObject,
  type Node,
  type ToolCatalog,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import type { NodeService } from '../nodes/index.js';
import { TOOLS_PROTOCOL } from '../nodes/service.js';
import { conformanceEnabled, pinnedVersions, reportConformance } from './updates.js';

export const TOOL_PREINSTALL_JOB = 'tool_preinstall';

/** `--tools` of master setup: `recommended`, `none` or a list of catalog names (array or comma-separated). */
export type ToolsChoice = 'recommended' | 'none' | readonly string[];

/** Resolves a setup choice to the list stored in `tools.preinstall`; throws on unknown tool names. */
export function preinstallList(choice: ToolsChoice | string): string[] {
  const list =
    choice === 'recommended'
      ? [...RECOMMENDED_TOOLS]
      : choice === 'none'
        ? []
        : (typeof choice === 'string' ? choice.split(',') : [...choice]).map((t) => t.trim()).filter(Boolean);
  const unknown = list.filter((t) => !(t in TOOL_CATALOG));
  if (unknown.length) {
    throw new Error(
      `unknown tool(s) ${unknown.join(', ')} (catalog: ${Object.keys(TOOL_CATALOG).join(', ')}; or recommended | none)`,
    );
  }
  return [...new Set(list)];
}

type Repos = Pick<Repositories, 'config' | 'inbox' | 'projects'>;

/** The tools `node` should have: `tools.preinstall` minus `tools.exclude[node.name]`. */
export function wantedTools(repos: Pick<Repositories, 'config'>, node: Pick<Node, 'name'>): string[] {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  const tools = resolveConfig(global ? { global } : {}).config.tools;
  const excluded = new Set(tools.exclude[node.name] ?? []);
  return tools.preinstall.filter((t) => !excluded.has(t));
}

/** `GET /tools/catalog`: the catalog with the preinstall flags. */
export function toolCatalog(repos: Pick<Repositories, 'config'>): ToolCatalog {
  const global = repos.config.get()?.data as ConfigOverrides | undefined;
  const tools = resolveConfig(global ? { global } : {}).config.tools;
  return {
    tools: Object.entries(TOOL_CATALOG as Record<string, ToolSpec>).map(([name, spec]) => ({
      name,
      package: spec.package,
      description: spec.description,
      category: spec.category,
      recommended: spec.recommended,
      preinstall: tools.preinstall.includes(name),
    })),
    preinstall: [...tools.preinstall],
    exclude: Object.fromEntries(Object.entries(tools.exclude).map(([k, v]) => [k, [...v]])),
  };
}

export interface ToolPreinstallDeps {
  nodes: Pick<NodeService, 'load' | 'tools' | 'changeTool'>;
  repos: Repos;
  events?: EventBus;
}

type Outcome = 'present' | 'installed' | 'failed' | 'unknown';

/** The `tool_preinstall` job: params `{node_id}`. */
export function toolPreinstallRunner(deps: ToolPreinstallDeps): JobRunner {
  return async ({ params, log, progress, signal }) => {
    const node = deps.nodes.load(String(params.node_id));
    const wanted = wantedTools(deps.repos, node);
    const listed = (await deps.nodes.tools(node.id)).tools;
    const results: Record<string, { outcome: Outcome; version: string | null; error?: string }> = {};
    for (const [i, name] of wanted.entries()) {
      signal.throwIfAborted();
      progress(Math.round((i / Math.max(wanted.length, 1)) * 100), name);
      const current = listed.find((t) => t.name === name)?.current ?? null;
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
      const global = deps.repos.config.get()?.data as ConfigOverrides | undefined;
      const pin = resolveConfig(global ? { global } : {}).config.tools.pins[name];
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
        results[name] = { outcome: 'failed', version: null, error: message.slice(0, 1500) };
        log(`${name}: failed: ${message}`);
        failed(deps, node, name, message);
      }
    }
    progress(100, 'done');
    return { node_id: node.id, tools: results } as unknown as JsonObject;
  };
}

function failed(deps: ToolPreinstallDeps, node: Node, name: string, why: string): void {
  const title = `Tool preinstall failed: ${name} on ${node.name}`;
  if (deps.repos.inbox.list({ status: 'open' }).some((i) => i.title === title)) return;
  const item = deps.repos.inbox.create({
    project_id: null,
    type: 'node',
    title,
    context:
      `Installing ${name} from the master's preinstall list (config \`tools.preinstall\`) on ${node.name} failed: ` +
      `${why.slice(0, 1500)}. Retry with \`vibem tool update ${name} --node ${node.name}\`, or exclude it for this ` +
      `node with \`tools.exclude.${node.name}\` (\`vibem config set --global\`). Runs still install it on first use.`,
    urgency: 'normal',
    created_by: 'system',
  });
  deps.events?.publish({
    type: 'inbox.created',
    actor: 'system',
    node_id: node.id,
    summary: title,
    data: item as unknown as JsonObject,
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
}

/** Queues preinstall jobs: on node connect ({@link onConnected}) and on changes of the list ({@link onEvent}). */
export class ToolPreinstallTrigger {
  constructor(private readonly opts: ToolPreinstallTriggerOptions) {}

  /** A node said hello: queue a pass when it has anything to install from the list. */
  onConnected(nodeId: string): void {
    if ((this.opts.nodes.protocolOf(nodeId) ?? 0) < TOOLS_PROTOCOL) return;
    let wanted: string[];
    try {
      wanted = wantedTools(this.opts.repos, this.opts.nodes.load(nodeId));
    } catch {
      return; // invalid global config: the config API reports it
    }
    if (wanted.length) this.opts.jobs.enqueue(toolPreinstallJob(nodeId, 'system'), { reuseActive: true });
  }

  /** `config.changed` of `tools.preinstall` / `tools.exclude` in the global layer: every connected node. */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    if (event.type !== 'config.changed') return;
    const data = event.data as { layer?: unknown; paths?: unknown };
    const paths = Array.isArray(data.paths) ? (data.paths as unknown[]) : [];
    const relevant = paths.some((p) => typeof p === 'string' && /^tools(\.(preinstall|exclude)(\.|$)|$)/.test(p));
    if (data.layer !== 'global' || !relevant) return;
    for (const node of this.opts.nodes.connectedNodes()) this.onConnected(node.id);
  }
}
