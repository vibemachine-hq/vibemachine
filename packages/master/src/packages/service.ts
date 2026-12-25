/**
 * Nix packages, master side (SPEC §17.32, task 298): the lists live in config — `packages.shared` (global layer) for
 * every node's shared profile, `packages.project` (effective per project) for the project's profile, the commit pins
 * of `tools.pins` (attr → nixpkgs commit; VM-1732: one pin list with the tool versions) and `packages.nixpkgs` (the
 * cluster's revision) — so every change has history, undo and an audit event (`config.changed`). Nodes converge to
 * them: on connect and on every change of `packages.*` or a tool list or pin the master
 * queues one `package_sync` job per connected node of protocol ≥ 11, which sends `packages.converge` (the profiles of
 * projects that no longer want packages are emptied). A node with nothing to install is never asked to bootstrap Nix.
 * Failures open one `node` inbox item per node and package.
 */
import {
  DEFAULT_CONFIG,
  isTestNode,
  NIX_ATTR,
  NIXPKGS_REVISION,
  packageRequestAttrs,
  packageRequestMarker,
  pinsOfKind,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type EventEnvelope,
  type JsonObject,
  type Node,
  type NodeNixProfile,
  type NodeNixProfiles,
  type NodePackageProfileSpec,
  type PackageNodeState,
  type PackagesOverview,
  type Project,
} from '@vibem/shared';
import type { ConfigService } from '../config/index.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import type { NodeService } from '../nodes/index.js';
import { PACKAGES_PROTOCOL } from '../nodes/service.js';
import { catalogEntries, entryNixAttrs, preinstallNixAttrs } from '../tools/preinstall.js';
import { diffRevisions, type NixpkgsEntry, type NixpkgsIndex } from './nixpkgs.js';

export const PACKAGE_SYNC_JOB = 'package_sync';
export const PACKAGE_GC_JOB = 'package_gc';
/** Builds the search index of a nixpkgs revision (task 304). */
export const NIXPKGS_INDEX_JOB = 'nixpkgs_index';
/** Version diff of the listed packages between the cluster's revision and the channel's newest (task 304). */
export const NIXPKGS_PREVIEW_JOB = 'nixpkgs_preview';

type Repos = Pick<Repositories, 'config' | 'projects' | 'inbox'>;

function globalLayer(repos: Pick<Repositories, 'config'>): ConfigOverrides | undefined {
  return repos.config.get()?.data as ConfigOverrides | undefined;
}

/** `packages` of the global layer alone (shared list, revision, pins). */
export function globalPackages(repos: Pick<Repositories, 'config'>): Config['packages'] {
  const global = globalLayer(repos);
  return resolveConfig(global ? { global } : {}).config.packages;
}

/** Effective `packages` of a project (its list, pins, policy); an invalid project config wants nothing. */
export function projectPackages(repos: Pick<Repositories, 'config'>, project: Project): Config['packages'] | null {
  const global = globalLayer(repos);
  try {
    return resolveConfig({ ...(global ? { global } : {}), project: project.config_overrides as ConfigOverrides }).config
      .packages;
  } catch {
    return null;
  }
}

/** The global nixpkgs-commit pins: the commit entries of the global `tools.pins` (VM-1732). */
export function globalPins(repos: Pick<Repositories, 'config'>): Record<string, string> {
  const global = globalLayer(repos);
  return pinsOfKind(resolveConfig(global ? { global } : {}).config.tools.pins, 'commit');
}

/** A project's nixpkgs-commit pins (its effective `tools.pins`); an invalid project config has none. */
export function projectPins(repos: Pick<Repositories, 'config'>, project: Project): Record<string, string> {
  return pinsOfKind(projectTools(repos, project)?.pins, 'commit');
}

/** Effective `tools` of a project (its tool list, policy); an invalid project config has none. */
export function projectTools(repos: Pick<Repositories, 'config'>, project: Project): Config['tools'] | null {
  const global = globalLayer(repos);
  try {
    return resolveConfig({ ...(global ? { global } : {}), project: project.config_overrides as ConfigOverrides }).config
      .tools;
  } catch {
    return null;
  }
}

/** The catalog's custom entries (global layer: the catalog is cluster-wide). */
function globalCustom(repos: Pick<Repositories, 'config'>): Config['tools']['custom'] {
  const global = globalLayer(repos);
  return resolveConfig(global ? { global } : {}).config.tools.custom;
}

/**
 * A project profile's packages (SPEC §17.32.1, task VM-872): the `nix` entries of the project's effective
 * `tools.project` plus the legacy `packages.project` (read until the migration, VM-873, so no package is lost).
 */
export function projectWanted(repos: Pick<Repositories, 'config'>, project: Project): string[] {
  const legacy = projectPackages(repos, project)?.project ?? [];
  const tools = projectTools(repos, project)?.project ?? [];
  return [...new Set([...legacy, ...entryNixAttrs(tools, globalCustom(repos))])];
}

/**
 * The agent policy of a project (or the global one): the effective `tools.agent_policy` (VM-1732: the one policy;
 * `packages.agent_policy` layers are migrated into it per layer). An invalid project config falls back to the global.
 */
export function agentPolicy(
  repos: Pick<Repositories, 'config'>,
  project: Pick<Project, 'config_overrides'> | null,
): Config['tools']['agent_policy'] {
  const global = globalLayer(repos);
  try {
    return resolveConfig({
      ...(global ? { global } : {}),
      ...(project?.config_overrides ? { project: project.config_overrides as ConfigOverrides } : {}),
    }).config.tools.agent_policy;
  } catch {
    try {
      return resolveConfig(global ? { global } : {}).config.tools.agent_policy;
    } catch {
      return DEFAULT_CONFIG.tools.agent_policy;
    }
  }
}

/**
 * Tool-list entries for nixpkgs attributes (task VM-872): the catalog name where a `nix` entry has the attribute,
 * else `nix:<attr>`.
 */
export function entriesFor(attrs: readonly string[], custom: Config['tools']['custom']): string[] {
  const byAttr = new Map<string, string>();
  for (const e of catalogEntries(custom))
    if (e.source === 'nix' && e.attr && !byAttr.has(e.attr)) byAttr.set(e.attr, e.name);
  return [...new Set(attrs.map((a) => byAttr.get(a) ?? `nix:${a}`))];
}

/** The shared profile's packages: `packages.shared` plus the `nix` entries of the tool preinstall list (task 296). */
export function sharedWanted(repos: Pick<Repositories, 'config'>, node?: Pick<Node, 'name'>): string[] {
  return [...new Set([...globalPackages(repos).shared, ...preinstallNixAttrs(repos, node)])];
}

/** `attr` → `attr@<commit>` when pinned to another revision than the cluster's. */
function withPins(attrs: readonly string[], pins: Readonly<Record<string, string>>, revision: string): string[] {
  return [...new Set(attrs)].map((a) => (pins[a] && pins[a] !== revision ? `${a}@${pins[a]}` : a));
}

/** What every node should hold: the shared profile and each live project's profile (only non-empty ones). */
export function desiredPackages(
  repos: Pick<Repositories, 'config' | 'projects'>,
  /** The node (its `tools.exclude` applies to catalog preinstalls); none = the cluster-wide view. */
  node?: Pick<Node, 'name'>,
): {
  revision: string;
  profiles: NodePackageProfileSpec[];
} {
  const g = globalPackages(repos);
  const gPins = globalPins(repos);
  const shared = sharedWanted(repos, node);
  // The checks of the owner's own catalog entries: the node runs them on what it installed (VM-2844).
  const checks = Object.values(globalCustom(repos)).flatMap((c) => (c.smoke ? [[c.attr, c.smoke] as const] : []));
  const smokeOf = (attrs: readonly string[]) => {
    const own = checks.filter(([attr]) => attrs.includes(attr));
    return own.length ? { smoke: Object.fromEntries(own) } : {};
  };
  const profiles: NodePackageProfileSpec[] = [
    { scope: 'shared', attrs: withPins(shared, gPins, g.nixpkgs), ...smokeOf(shared) },
  ];
  for (const project of repos.projects.list()) {
    if (project.status === 'archived') continue;
    const attrs = projectWanted(repos, project);
    if (attrs.length) {
      profiles.push({
        scope: 'project',
        project_id: project.id,
        attrs: withPins(attrs, projectPins(repos, project), g.nixpkgs),
        ...smokeOf(attrs),
      });
    }
  }
  return { revision: g.nixpkgs, profiles };
}

const wantsAnything = (d: { profiles: NodePackageProfileSpec[] }) => d.profiles.some((p) => p.attrs.length > 0);

export function packageSyncJob(nodeId: string, createdBy: string) {
  return {
    kind: PACKAGE_SYNC_JOB,
    scope: 'node' as const,
    node_id: nodeId,
    runs_on: 'master' as const,
    params: { node_id: nodeId },
    max_attempts: 1,
    created_by: createdBy,
  };
}

export function packageGcJob(nodeId: string, createdBy: string) {
  return { ...packageSyncJob(nodeId, createdBy), kind: PACKAGE_GC_JOB };
}

interface NodeProfile {
  scope: 'shared' | 'project';
  project_id?: string;
  packages: { attr: string; version: string | null; revision: string | null }[];
  /** Since VM-1267; older nodes send neither. */
  generation?: number | null;
  failed?: { attr: string; error: string; log?: string; at?: string }[];
  /** Since VM-2844; absent when no check failed. */
  failed_checks?: { attr: string; command: string; output: string; at: string }[];
}

export interface PackageJobDeps {
  nodes: Pick<NodeService, 'load' | 'packages'>;
  repos: Repos;
  events?: EventBus;
}

/** The `package_sync` job: params `{node_id}`. */
export function packageSyncRunner(deps: PackageJobDeps): JobRunner {
  return async ({ params, log, progress }) => {
    const node = deps.nodes.load(String(params.node_id));
    const desired = desiredPackages(deps.repos, node);
    const listed = (await deps.nodes.packages(node.id, { type: 'packages.list' })) as {
      bootstrapped?: boolean;
      profiles?: NodeProfile[];
    };
    const onNode = listed.profiles ?? [];
    if (!wantsAnything(desired) && !onNode.some((p) => p.packages.length > 0)) {
      log('nothing to install and nothing installed: skipped (Nix is not bootstrapped for nothing)');
      return { node_id: node.id, skipped: true };
    }
    // Project profiles on the node that no longer want packages (archived, deleted, emptied) are emptied.
    const wanted = new Set(desired.profiles.map((p) => p.project_id ?? ''));
    for (const p of onNode) {
      if (p.scope === 'project' && p.project_id && !wanted.has(p.project_id) && p.packages.length > 0) {
        desired.profiles.push({ scope: 'project', project_id: p.project_id, attrs: [] });
      }
    }
    progress(10, `converging ${desired.profiles.length} profile(s) to nixpkgs ${desired.revision.slice(0, 12)}`);
    log(
      desired.profiles
        .map((p) => `${p.scope === 'shared' ? 'shared' : `project ${p.project_id}`}: ${p.attrs.join(' ') || '(empty)'}`)
        .join('\n'),
    );
    const result = (await deps.nodes.packages(node.id, { type: 'packages.converge', ...desired })) as {
      profiles?: (NodeProfile & {
        installed: string[];
        removed: string[];
        failed: { attr: string; error: string }[];
      })[];
    };
    for (const p of result.profiles ?? []) {
      const where = p.scope === 'shared' ? 'shared' : `project ${p.project_id}`;
      if (p.installed.length) log(`${where}: installed ${p.installed.join(', ')}`);
      if (p.removed.length) log(`${where}: removed ${p.removed.join(', ')}`);
      // Installed now or no longer wanted: an open failure item of the package has nothing left to say (VM-166).
      const health = new HealthItems({ repos: deps.repos, events: deps.events });
      for (const attr of p.installed) health.resolve(packageKey(attr, node.id, p), `${attr} is installed`);
      for (const attr of p.removed) health.resolve(packageKey(attr, node.id, p), `${attr} was removed`);
      for (const f of p.failed) {
        log(`${where}: ${f.attr} failed: ${f.error}`);
        failed(deps, node, p, f.attr, f.error);
      }
      for (const c of p.failed_checks ?? []) log(`${where}: check of ${c.attr} (${c.command}) failed: ${c.output}`);
    }
    progress(100, 'done');
    return {
      node_id: node.id,
      revision: desired.revision,
      profiles: (result.profiles ?? []) as unknown as JsonObject[],
    };
  };
}

/** The `package_gc` job: params `{node_id}`. */
export function packageGcRunner(deps: Pick<PackageJobDeps, 'nodes'>): JobRunner {
  return async ({ params, log }) => {
    const node = deps.nodes.load(String(params.node_id));
    const r = (await deps.nodes.packages(node.id, { type: 'packages.gc' })) as { freed_mb?: number };
    log(`freed ${r.freed_mb ?? 0} MiB`);
    return { node_id: node.id, ...r } as JsonObject;
  };
}

/** Key of a package's "install failed" health item: per attribute, node and profile (task VM-166). */
export const packageKey = (attr: string, nodeId: string, p: { project_id?: string | null }) =>
  `package:${attr}@${nodeId}@${p.project_id ?? 'shared'}`;

function failed(deps: PackageJobDeps, node: Node, p: NodeProfile, attr: string, why: string): void {
  const project = p.project_id ? deps.repos.projects.get(p.project_id) : undefined;
  const title = `Package install failed: ${attr} on ${node.name}${project ? ` (${project.slug})` : ''}`;
  if (deps.repos.inbox.list({ status: 'open' }).some((i) => i.title === title)) return;
  const list = project ? `packages.project of ${project.slug}` : 'packages.shared';
  new HealthItems({ repos: deps.repos, events: deps.events }).raise({
    key: packageKey(attr, node.id, p),
    project_id: project?.id ?? null,
    node_id: node.id,
    title,
    context:
      `Installing the Nix package \`${attr}\` (${list}) on ${node.name} failed: ${why.slice(0, 1500)}. Check the ` +
      `attribute name (\`vibem pkg search\`), remove it (\`vibem pkg rm ${attr}${project ? ` -p ${project.slug}` : ''}\`) ` +
      `or retry with \`vibem pkg sync\`.` +
      '\n\nThis item resolves itself when a later sync installs or removes it.',
  });
}

export interface PackageTriggerOptions {
  jobs: Pick<JobService, 'enqueue'>;
  nodes: Pick<NodeService, 'connectedNodes' | 'protocolOf'>;
  repos: Pick<Repositories, 'config' | 'projects'> & Partial<Pick<Repositories, 'nodes'>>;
}

/** Queues `package_sync` jobs on node connect and on changes of `packages.*` (any layer). */
export class PackageSyncTrigger {
  constructor(private readonly opts: PackageTriggerOptions) {}

  /** A node said hello: sync when anything is wanted (a node with nothing to do is not bothered). */
  onConnected(nodeId: string, force = false): void {
    if ((this.opts.nodes.protocolOf(nodeId) ?? 0) < PACKAGES_PROTOCOL) return;
    // A run's test machine joined as a node (VM-667) is a fixture: no package sync.
    if (this.opts.repos.nodes && isTestNode(this.opts.repos.nodes.get(nodeId) ?? {})) return;
    if (!force) {
      try {
        if (!wantsAnything(desiredPackages(this.opts.repos))) return;
      } catch {
        return; // invalid global config: the config API reports it
      }
    }
    this.opts.jobs.enqueue(packageSyncJob(nodeId, 'system'), { reuseQueued: true });
  }

  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    if (event.type !== 'config.changed') return;
    const paths = (event.data as { paths?: unknown }).paths;
    const relevant =
      Array.isArray(paths) &&
      paths.some(
        (p) => typeof p === 'string' && /^(packages|tools\.(preinstall|project|exclude|custom|pins))(\.|$)/.test(p),
      );
    if (!relevant) return;
    // Forced: a list that became empty still has to empty the nodes' profiles.
    for (const node of this.opts.nodes.connectedNodes()) this.onConnected(node.id, true);
  }
}

export function nixpkgsIndexJob(channel: string, revision: string, createdBy: string) {
  return {
    kind: NIXPKGS_INDEX_JOB,
    scope: 'global' as const,
    runs_on: 'master' as const,
    params: { channel, revision },
    key: `nixpkgs_index:${revision}`,
    max_attempts: 2,
    created_by: createdBy,
  };
}

export function nixpkgsPreviewJob(channel: string, createdBy: string) {
  return {
    kind: NIXPKGS_PREVIEW_JOB,
    scope: 'global' as const,
    runs_on: 'master' as const,
    params: { channel },
    max_attempts: 1,
    created_by: createdBy,
  };
}

/** The `nixpkgs_index` job: params `{channel, revision}`. */
export function nixpkgsIndexRunner(index: NixpkgsIndex): JobRunner {
  return async ({ params, log }) => {
    const revision = String(params.revision);
    log(`indexing ${String(params.channel)} ${revision.slice(0, 12)}…`);
    const n = await index.build(String(params.channel), revision);
    log(n === null ? 'already indexed' : `${n} packages`);
    return { revision, packages: n };
  };
}

/** Packages on any list (shared + live projects) that follow the cluster revision (pinned ones excluded). */
export function listedPackages(repos: Pick<Repositories, 'config' | 'projects'>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (attr: string, scope: string, pins: Readonly<Record<string, string>>) => {
    if (pins[attr]) return;
    out.set(attr, [...(out.get(attr) ?? []), scope]);
  };
  for (const a of sharedWanted(repos)) add(a, 'shared', globalPins(repos));
  for (const project of repos.projects.list()) {
    if (project.status === 'archived') continue;
    const pins = projectPins(repos, project);
    for (const a of projectWanted(repos, project)) add(a, `project:${project.slug}`, pins);
  }
  return out;
}

/** The `nixpkgs_preview` job: params `{channel}` → `{channel, from, to, changes[], unchanged}`. */
export function nixpkgsPreviewRunner(deps: {
  repos: Pick<Repositories, 'config' | 'projects'>;
  index: NixpkgsIndex;
  source: { current(channel: string): Promise<{ revision: string }> };
}): JobRunner {
  return async ({ params, log, progress }) => {
    const channel = String(params.channel);
    const from = globalPackages(deps.repos).nixpkgs;
    const { revision: to } = await deps.source.current(channel);
    log(`${channel}: ${from.slice(0, 12)} → ${to.slice(0, 12)}`);
    progress(10, `indexing ${from.slice(0, 12)}`);
    await deps.index.build(channel, from);
    progress(50, `indexing ${to.slice(0, 12)}`);
    await deps.index.build(channel, to);
    const { changes, unchanged } = await diffRevisions(deps.index, from, to, listedPackages(deps.repos));
    for (const c of changes) log(`${c.attr}: ${c.from ?? '(none)'} → ${c.to ?? '(gone)'}`);
    progress(100, 'done');
    return { channel, from, to, changes: changes as unknown as JsonObject[], unchanged };
  };
}

/** Gate of approval items for packages agents asked for (task 305). */
export const PACKAGE_GATE = 'package_install';

/** Who asks for packages (the API's token grant, reduced to what matters here). */
export type PackageRequester =
  | { kind: 'owner'; actor: string }
  | { kind: 'controller'; project: string | null; actor: string }
  | { kind: 'run'; run: string; project: string; actor: string };

export interface PackageRequestResult {
  /** listed = already on a list; installing = added (nodes converge); pending_approval = waits for the owner. */
  status: 'listed' | 'installing' | 'pending_approval';
  project: string;
  attrs: string[];
  approval_id: string | null;
}

export interface PackageRequestState {
  state: 'pending_approval' | 'rejected' | 'installing' | 'installed' | 'failed';
  missing: string[];
  error: string | null;
}

export interface PackageServiceOptions {
  repos: Pick<Repositories, 'config' | 'projects'> & Partial<Pick<Repositories, 'inbox' | 'runs' | 'jobs'>>;
  events?: EventBus;
  config: Pick<ConfigService, 'patchGlobal' | 'patchProject'>;
  nodes: Pick<NodeService, 'list' | 'connectedNodes' | 'protocolOf' | 'packages' | 'load'>;
  jobs?: Pick<JobService, 'enqueue'>;
  /** nixpkgs search index (task 304); without it search is unavailable and attributes are not checked. */
  index?: NixpkgsIndex;
}

/** The `/packages` API: lists (config edits), per-node state, sync and GC jobs. */
export class PackageService {
  constructor(private readonly opts: PackageServiceOptions) {}

  private project(ref: string | undefined): Project | undefined {
    if (!ref) return undefined;
    const project = this.opts.repos.projects.resolve(ref);
    if (!project) throw HttpError.notFound('project not found');
    return project;
  }

  /** `GET /packages[?project=]`: the wanted list of the scope and what each node has of it. */
  async overview(projectRef?: string): Promise<PackagesOverview> {
    const project = this.project(projectRef);
    const g = globalPackages(this.opts.repos);
    const wanted = project ? projectWanted(this.opts.repos, project) : sharedWanted(this.opts.repos);
    const connected = new Set(this.opts.nodes.connectedNodes().map((n) => n.id));
    const nodes: PackageNodeState[] = [];
    for (const node of this.opts.nodes.list()) {
      const base = { node_id: node.id, node_name: node.name };
      if (!connected.has(node.id)) {
        nodes.push({ ...base, state: 'offline', bootstrapped: null, installed: [], missing: wanted, error: null });
        continue;
      }
      if ((this.opts.nodes.protocolOf(node.id) ?? 0) < PACKAGES_PROTOCOL) {
        nodes.push({ ...base, state: 'outdated', bootstrapped: null, installed: [], missing: wanted, error: null });
        continue;
      }
      try {
        const listed = (await this.opts.nodes.packages(node.id, { type: 'packages.list' })) as {
          bootstrapped?: boolean;
          profiles?: NodeProfile[];
        };
        const profile = (listed.profiles ?? []).find((p) =>
          project ? p.scope === 'project' && p.project_id === project.id : p.scope === 'shared',
        );
        const installed = (profile?.packages ?? []).map((p) => ({
          attr: p.attr,
          version: p.version,
          revision: p.revision,
        }));
        const have = new Set(installed.map((p) => p.attr));
        const missing = wanted.filter((a) => !have.has(a));
        // A sync that failed as a whole (e.g. the Nix bootstrap) names no package: its error says why (VM-3023).
        const last = missing.length
          ? this.opts.repos.jobs?.list({ kind: PACKAGE_SYNC_JOB, node_id: node.id, limit: 1 })[0]
          : undefined;
        nodes.push({
          ...base,
          state: missing.length ? 'pending' : 'ok',
          bootstrapped: listed.bootstrapped ?? null,
          installed,
          missing,
          error: last?.status === 'failed' ? (last.error ?? 'the last package sync failed').slice(0, 500) : null,
          ...(profile?.failed_checks?.length ? { failed_checks: profile.failed_checks } : {}),
        });
      } catch (err) {
        nodes.push({
          ...base,
          state: 'error',
          bootstrapped: null,
          installed: [],
          missing: wanted,
          error: (err as Error).message.slice(0, 500),
        });
      }
    }
    return {
      scope: project ? 'project' : 'shared',
      project_id: project?.id ?? null,
      nixpkgs: g.nixpkgs,
      channel: g.channel,
      pins: project ? projectPins(this.opts.repos, project) : globalPins(this.opts.repos),
      agent_policy: agentPolicy(this.opts.repos, project ?? null),
      wanted,
      nodes,
    };
  }

  /**
   * `GET /nodes/:id/packages` (VM-1267): every Nix profile of one node — the shared profile and the profile of each
   * project that wants packages or still has some there — with its generation, versions, missing packages and what the
   * node's last converge failed on, plus the node's newest `package_sync` job.
   */
  async nodeProfiles(ref: string): Promise<NodeNixProfiles> {
    const node = this.opts.nodes.load(ref);
    const g = globalPackages(this.opts.repos);
    const last = this.opts.repos.jobs?.list({ kind: PACKAGE_SYNC_JOB, node_id: node.id, limit: 1 })[0];
    const base = {
      node_id: node.id,
      node_name: node.name,
      nixpkgs: g.nixpkgs,
      sync: last
        ? { job_id: last.id, status: last.status, created_at: last.created_at, ended_at: last.ended_at ?? null }
        : null,
    };
    // What the lists want: the shared profile (this node's exclusions apply) and every live project with packages.
    const wanted = new Map<string, { project: Project | null; attrs: string[] }>([
      ['', { project: null, attrs: sharedWanted(this.opts.repos, node) }],
    ]);
    for (const project of this.opts.repos.projects.list()) {
      if (project.status === 'archived') continue;
      const attrs = projectWanted(this.opts.repos, project);
      if (attrs.length) wanted.set(project.id, { project, attrs });
    }
    const offline = (state: NodeNixProfiles['state'], error: string | null): NodeNixProfiles => ({
      ...base,
      state,
      bootstrapped: null,
      error,
      profiles: [],
    });
    if (!this.opts.nodes.connectedNodes().some((n) => n.id === node.id)) return offline('offline', null);
    if ((this.opts.nodes.protocolOf(node.id) ?? 0) < PACKAGES_PROTOCOL) {
      return offline('outdated', `the node speaks protocol < ${PACKAGES_PROTOCOL}: update it`);
    }
    let listed: { bootstrapped?: boolean; profiles?: NodeProfile[] };
    try {
      listed = (await this.opts.nodes.packages(node.id, { type: 'packages.list' })) as typeof listed;
    } catch (err) {
      return offline('error', (err as Error).message.slice(0, 500));
    }
    const onNode = new Map((listed.profiles ?? []).map((p) => [p.scope === 'shared' ? '' : (p.project_id ?? ''), p]));
    const profiles: NodeNixProfile[] = [];
    for (const key of new Set([...wanted.keys(), ...onNode.keys()])) {
      const want = wanted.get(key);
      const have = onNode.get(key);
      // A project profile nothing wants and that holds nothing (emptied earlier) is not worth a line.
      if (!want && !have?.packages.length) continue;
      const project = want?.project ?? (key ? (this.opts.repos.projects.get(key) ?? null) : null);
      const attrs = want?.attrs ?? [];
      const installed = (have?.packages ?? []).map((p) => ({ attr: p.attr, version: p.version, revision: p.revision }));
      const present = new Set(installed.map((p) => p.attr));
      const missing = attrs.filter((a) => !present.has(a));
      const failed = (have?.failed ?? []).map((f) => ({
        attr: f.attr,
        error: f.error,
        log: f.log ?? f.error,
        at: f.at ?? '',
      }));
      const extra = installed.some((p) => !attrs.includes(p.attr));
      const state: NodeNixProfile['state'] = failed.some((f) => missing.includes(f.attr))
        ? 'failed'
        : missing.length
          ? 'pending'
          : extra
            ? 'stale'
            : 'ok';
      profiles.push({
        scope: key ? 'project' : 'shared',
        project_id: key || null,
        project_name: project?.name ?? null,
        project_slug: project?.slug ?? null,
        generation: have?.generation ?? null,
        state,
        wanted: attrs,
        installed,
        missing,
        failed,
      });
    }
    profiles.sort(
      (a, b) =>
        Number(a.scope === 'project') - Number(b.scope === 'project') ||
        (a.project_name ?? a.project_id ?? '').localeCompare(b.project_name ?? b.project_id ?? ''),
    );
    return { ...base, state: 'ok', bootstrapped: listed.bootstrapped ?? null, error: null, profiles };
  }

  /**
   * Adds packages to the shared list (global layer) or a project's list (its layer). With the cluster revision
   * indexed, unknown attributes are refused (with suggestions) before any node tries them.
   */
  async add(
    attrs: readonly string[],
    projectRef: string | undefined,
    actor: string,
  ): Promise<{ scope: string; wanted: string[] }> {
    const index = this.opts.index;
    const revision = globalPackages(this.opts.repos).nixpkgs;
    if (index && attrs.every((a) => NIX_ATTR.test(a)) && (await index.has(revision))) {
      const known = await index.load(revision);
      for (const a of attrs) {
        if (known.has(a)) continue;
        const near = (await index.search(revision, a.split('.').pop()!, 5)).map((e) => e.attr);
        throw new HttpError(
          400,
          'validation_failed',
          `nixpkgs ${revision.slice(0, 12)} has no package ${a}${near.length ? ` (did you mean ${near.join(', ')}?)` : ''}`,
          [{ path: 'body.attrs', message: `unknown nixpkgs attribute ${a}` }],
        );
      }
    }
    return this.edit(attrs, projectRef, actor, (list) => [...new Set([...list, ...attrs])]);
  }

  /**
   * `GET /packages/search`: nixpkgs packages of the cluster revision by attribute and description. A revision not
   * indexed yet → 409 `index_building` with the `nixpkgs_index` job to wait for.
   */
  async search(query: string, limit = 50): Promise<{ revision: string; items: NixpkgsEntry[] }> {
    const index = this.requireIndex();
    const g = globalPackages(this.opts.repos);
    if (!(await index.has(g.nixpkgs))) {
      const jobs = this.opts.jobs;
      if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
      // One index job per revision (a key, not reuseActive: that would hand out another revision's job).
      const { job } = jobs.enqueue(nixpkgsIndexJob(g.channel, g.nixpkgs, 'system'));
      throw HttpError.conflict(
        `indexing nixpkgs ${g.nixpkgs.slice(0, 12)} (about a minute); retry when job ${job.id} ended`,
        {
          reason: 'index_building',
          job_id: job.id,
        },
      );
    }
    return { revision: g.nixpkgs, items: await index.search(g.nixpkgs, query, limit) };
  }

  /** `POST /packages/nixpkgs/preview`: queues the version diff against the channel's newest revision. */
  preview(channel: string | undefined, actor: string): { job_id: string } {
    this.requireIndex();
    const jobs = this.opts.jobs;
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const ch = channel ?? globalPackages(this.opts.repos).channel;
    return { job_id: jobs.enqueue(nixpkgsPreviewJob(ch, actor), { reuseActive: true }).job.id };
  }

  /** `POST /packages/nixpkgs`: moves the cluster to a nixpkgs commit (config; nodes re-install in package_sync). */
  setRevision(revision: string, actor: string): { nixpkgs: string; previous: string } {
    if (!NIXPKGS_REVISION.test(revision)) {
      throw new HttpError(400, 'validation_failed', 'revision must be a 40-hex nixpkgs commit', [
        { path: 'body.revision', message: 'expected a 40-hex nixpkgs commit' },
      ]);
    }
    const previous = globalPackages(this.opts.repos).nixpkgs;
    this.opts.config.patchGlobal({ packages: { nixpkgs: revision } }, actor);
    return { nixpkgs: revision, previous };
  }

  /**
   * `POST /packages/requests` (task 305): an agent (run or controller token) asks for packages for its project.
   * Policy `tools.agent_policy` of the project: `allow` adds them, `catalog` adds catalog packages
   * (`packages.catalog`) and asks the owner for the rest, `ask` asks for everything. Owners are never asked. Asking
   * = one `approval` inbox item (gate `package_install`) with versions and descriptions when the revision is indexed
   * and the requesting run's tasks; approving it adds the packages ({@link onEvent}).
   */
  async request(
    who: PackageRequester,
    attrs: readonly string[],
    projectRef: string | undefined,
    reason?: string,
  ): Promise<PackageRequestResult> {
    const project =
      who.kind === 'run'
        ? this.opts.repos.projects.get(who.project)
        : who.kind === 'controller' && who.project
          ? this.opts.repos.projects.get(who.project)
          : this.project(projectRef);
    if (!project) throw HttpError.notFound('project not found (pass project for owner and global controller tokens)');
    if (attrs.length === 0) throw new HttpError(400, 'validation_failed', 'no packages given');
    for (const a of attrs) checkAttr(a);
    const known = await this.knownAttrs();
    if (known) {
      const unknown = attrs.filter((a) => !known.has(a));
      if (unknown.length) {
        throw new HttpError(
          400,
          'validation_failed',
          `nixpkgs has no package ${unknown.join(', ')} (vibem pkg search)`,
          [{ path: 'body.attrs', message: `unknown nixpkgs attribute ${unknown[0]}` }],
        );
      }
    }
    const g = globalPackages(this.opts.repos);
    const p = projectPackages(this.opts.repos, project) ?? g;
    const listed = new Set([...sharedWanted(this.opts.repos), ...projectWanted(this.opts.repos, project)]);
    const wanted = [...new Set(attrs)].filter((a) => !listed.has(a));
    const base = { project: project.slug, attrs: [...new Set(attrs)] };
    if (wanted.length === 0) return { ...base, status: 'listed', approval_id: null };
    // The agent allowlist stays `packages.catalog`, not the tool catalog (SPEC §17.32.1).
    const catalog = new Set(p.catalog);
    const policy = agentPolicy(this.opts.repos, project);
    const free =
      who.kind === 'owner' || policy === 'allow' || (policy === 'catalog' && wanted.every((a) => catalog.has(a)));
    if (free) {
      this.addToProjectTools(project, wanted, who.actor);
      return { ...base, status: 'installing', approval_id: null };
    }
    return { ...base, status: 'pending_approval', approval_id: (await this.approval(who, project, wanted, reason)).id };
  }

  /** `GET /packages/requests/state`: whether requested packages are on the requester's node (or every connected one). */
  async requestState(
    who: PackageRequester,
    attrs: readonly string[],
    approvalId: string | undefined,
    projectRef: string | undefined,
  ): Promise<PackageRequestState> {
    for (const a of attrs) checkAttr(a);
    const inbox = this.opts.repos.inbox;
    if (approvalId && inbox) {
      const item = inbox.get(approvalId);
      const own = who.kind === 'owner' ? null : who.project;
      if (!item || item.gate !== PACKAGE_GATE || (own && item.project_id !== own)) {
        throw HttpError.notFound('package request not found');
      }
      if (item.status === 'open') return { state: 'pending_approval', missing: [...attrs], error: null };
      if (item.answer?.option !== 'approve') {
        return { state: 'rejected', missing: [...attrs], error: item.answer?.text ?? null };
      }
    }
    const project =
      who.kind === 'run'
        ? this.opts.repos.projects.get(who.project)
        : who.kind === 'controller' && who.project
          ? this.opts.repos.projects.get(who.project)
          : this.project(projectRef);
    if (!project) throw HttpError.notFound('project not found');
    const runNode = who.kind === 'run' ? this.opts.repos.runs?.get(who.run)?.node_id : undefined;
    const nodes = runNode
      ? [this.opts.nodes.load(runNode)]
      : this.opts.nodes.connectedNodes().filter((n) => (this.opts.nodes.protocolOf(n.id) ?? 0) >= PACKAGES_PROTOCOL);
    const missing = new Set<string>();
    for (const node of nodes) {
      const listed = (await this.opts.nodes.packages(node.id, { type: 'packages.list' })) as {
        profiles?: NodeProfile[];
      };
      const have = new Set(
        (listed.profiles ?? [])
          .filter((pr) => pr.scope === 'shared' || pr.project_id === project.id)
          .flatMap((pr) => pr.packages.map((x) => x.attr)),
      );
      for (const a of attrs) if (!have.has(a)) missing.add(a);
      const failedItem = inbox
        ?.list({ status: 'open' })
        .find((i) =>
          [...missing].some((a) => i.title === `Package install failed: ${a} on ${node.name} (${project.slug})`),
        );
      if (failedItem) return { state: 'failed', missing: [...missing], error: failedItem.context.slice(0, 1000) };
    }
    return { state: missing.size ? 'installing' : 'installed', missing: [...missing], error: null };
  }

  /** Approving a package request adds its packages to the project's list (as the owner who answered). */
  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    if (event.type !== 'inbox.answered') return;
    const item = event.data as {
      id?: string;
      gate?: unknown;
      project_id?: unknown;
      context?: unknown;
      answer?: { option?: unknown; by?: unknown } | null;
      status?: unknown;
    };
    if (item.gate !== PACKAGE_GATE || item.answer?.option !== 'approve' || typeof item.project_id !== 'string') return;
    // Only the owner approves (task 306; the inbox refuses other answerers, this is the second line of defence).
    if (item.answer.by !== 'owner') return;
    const attrs = packageRequestAttrs(typeof item.context === 'string' ? item.context : '').filter((a) =>
      NIX_ATTR.test(a),
    );
    if (!attrs.length) return;
    const project = this.opts.repos.projects.get(item.project_id);
    if (!project || project.status === 'archived') return;
    this.addToProjectTools(project, attrs, 'owner');
  }

  /**
   * Lists packages in the project's `tools.project` (SPEC §17.32.1, task VM-872): as catalog names where a `nix`
   * entry has the attribute, else `nix:<attr>`; entries already listed stay once.
   */
  addToProjectTools(project: Project, attrs: readonly string[], actor: string): string[] {
    const current = projectTools(this.opts.repos, project)?.project ?? [];
    const next = [...new Set([...current, ...entriesFor(attrs, globalCustom(this.opts.repos))])];
    this.opts.config.patchProject(project, { tools: { project: next } }, actor);
    return next;
  }

  /**
   * Refuses attributes the indexed cluster revision does not have (custom catalog entries, task 307); without an
   * index nothing is checked (the node reports the failure on install).
   */
  async assertKnown(attrs: readonly string[], path = 'body.attr'): Promise<void> {
    const known = await this.knownAttrs();
    const unknown = known ? attrs.filter((a) => !known.has(a)) : [];
    if (unknown.length) {
      throw new HttpError(400, 'validation_failed', `nixpkgs has no package ${unknown.join(', ')} (vibem pkg search)`, [
        { path, message: `unknown nixpkgs attribute ${unknown[0]}` },
      ]);
    }
  }

  /** nixpkgs descriptions of attributes (the indexed cluster revision; none without an index). */
  async describe(attrs: readonly string[]): Promise<Map<string, string>> {
    const known = await this.knownAttrs();
    const out = new Map<string, string>();
    for (const a of attrs) {
      const d = known?.get(a)?.description;
      if (d) out.set(a, d);
    }
    return out;
  }

  private async knownAttrs(): Promise<Map<string, NixpkgsEntry> | null> {
    const index = this.opts.index;
    const revision = globalPackages(this.opts.repos).nixpkgs;
    if (!index || !(await index.has(revision))) return null;
    return index.load(revision);
  }

  private async approval(who: PackageRequester, project: Project, attrs: string[], reason: string | undefined) {
    const inbox = this.opts.repos.inbox;
    if (!inbox) throw new HttpError(503, 'unavailable', 'the inbox is not available on this master');
    const title = `Install ${attrs.join(', ')} for ${project.slug}`.slice(0, 200);
    const open = inbox.list({ status: 'open' }).find((i) => i.gate === PACKAGE_GATE && i.title === title);
    if (open) return open;
    const known = await this.knownAttrs();
    const run = who.kind === 'run' ? this.opts.repos.runs?.get(who.run) : undefined;
    const lines = attrs.map((a) => {
      const e = known?.get(a);
      return `- \`${a}\`${e ? ` ${e.version} — ${e.description || 'no description'}` : ''}`;
    });
    const item = inbox.create({
      project_id: project.id,
      type: 'approval',
      gate: PACKAGE_GATE,
      title,
      context:
        `${who.kind === 'run' ? `Run ${who.run}` : who.actor} asks to install Nix packages into the project's profile ` +
        `(policy \`tools.agent_policy\`):\n\n${lines.join('\n')}\n\n` +
        (reason ? `Reason: ${reason.slice(0, 1000)}\n\n` : '') +
        `Approve adds them to the project tools (\`tools.project\`) of ${project.slug}; every node installs them. ` +
        // Last, after every text of the requester: only the marker that ends the context is read back.
        packageRequestMarker(attrs),
      options: [
        { key: 'approve', label: 'Approve (install)' },
        { key: 'reject', label: 'Reject' },
      ],
      task_ids: run?.task_ids ?? [],
      ...(run ? { run_id: run.id } : {}),
      created_by: who.actor,
    });
    this.opts.events?.publish({
      type: 'inbox.created',
      actor: who.actor,
      project_id: project.id,
      ...(run ? { run_id: run.id } : {}),
      summary: title,
      data: item as unknown as JsonObject,
    });
    return item;
  }

  private requireIndex(): NixpkgsIndex {
    if (!this.opts.index) throw new HttpError(503, 'unavailable', 'nixpkgs search is not available on this master');
    return this.opts.index;
  }

  remove(attrs: readonly string[], projectRef: string | undefined, actor: string): { scope: string; wanted: string[] } {
    const drop = new Set(attrs);
    const result = this.edit(attrs, projectRef, actor, (list) => list.filter((a) => !drop.has(a)));
    this.dropStalePins(attrs, actor);
    return result;
  }

  /** A global pin goes with the package's last list entry (task 307): no list → nothing installs it any more. */
  dropStalePins(attrs: readonly string[], actor: string): void {
    const pins = globalPins(this.opts.repos);
    const stale = [...new Set(attrs)].filter((a) => pins[a] && !this.onAnyList(a));
    if (stale.length) {
      this.opts.config.patchGlobal({ tools: { pins: Object.fromEntries(stale.map((a) => [a, null])) } }, actor);
    }
  }

  /** Whether a package is on the shared list or the list of any live project. */
  private onAnyList(attr: string): boolean {
    if (sharedWanted(this.opts.repos).includes(attr)) return true;
    return this.opts.repos.projects
      .list()
      .some((p) => p.status !== 'archived' && projectWanted(this.opts.repos, p).includes(attr));
  }

  /** Pins a package to a nixpkgs commit (global `tools.pins`, VM-1732), or unpins it (`revision` null). */
  pin(attr: string, revision: string | null, actor: string): { pins: Record<string, string> } {
    checkAttr(attr);
    if (revision !== null && !NIXPKGS_REVISION.test(revision)) {
      throw new HttpError(400, 'validation_failed', 'revision must be a 40-hex nixpkgs commit', [
        { path: 'body.revision', message: 'expected a 40-hex nixpkgs commit' },
      ]);
    }
    this.opts.config.patchGlobal({ tools: { pins: { [attr]: revision } } }, actor);
    return { pins: globalPins(this.opts.repos) };
  }

  /** Queues `package_sync` (or `package_gc`) on one node or every connected node of protocol ≥ 11. */
  enqueue(kind: 'sync' | 'gc', nodeRef: string | undefined, actor: string): { job_ids: string[] } {
    const jobs = this.opts.jobs;
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const targets = nodeRef
      ? [this.opts.nodes.load(nodeRef)]
      : this.opts.nodes.connectedNodes().filter((n) => (this.opts.nodes.protocolOf(n.id) ?? 0) >= PACKAGES_PROTOCOL);
    const job_ids = targets.map(
      (n) =>
        jobs.enqueue(
          kind === 'sync' ? packageSyncJob(n.id, actor) : packageGcJob(n.id, actor),
          kind === 'sync' ? { reuseQueued: true } : { reuseActive: true },
        ).job.id,
    );
    return { job_ids };
  }

  private edit(
    attrs: readonly string[],
    projectRef: string | undefined,
    actor: string,
    change: (list: string[]) => string[],
  ): { scope: string; wanted: string[] } {
    if (attrs.length === 0) throw new HttpError(400, 'validation_failed', 'no packages given');
    for (const a of attrs) checkAttr(a);
    const project = this.project(projectRef);
    if (project) {
      const current = projectPackages(this.opts.repos, project)?.project ?? [];
      const next = change(current);
      this.opts.config.patchProject(project, { packages: { project: next } }, actor);
      return { scope: `project:${project.slug}`, wanted: next };
    }
    const next = change(globalPackages(this.opts.repos).shared);
    this.opts.config.patchGlobal({ packages: { shared: next } }, actor);
    return { scope: 'shared', wanted: next };
  }
}

function checkAttr(attr: string): void {
  if (!NIX_ATTR.test(attr)) {
    throw new HttpError(400, 'validation_failed', `invalid nixpkgs attribute: ${attr}`, [
      { path: 'body.attrs', message: 'expected a nixpkgs attribute such as ripgrep or python3Packages.requests' },
    ]);
  }
}
