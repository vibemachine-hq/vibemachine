/**
 * Nix packages, master side (SPEC §17.32, task 298): the lists live in config — `packages.shared` (global layer) for
 * every node's shared profile, `packages.project` (effective per project) for the project's profile, `packages.pins`
 * (attr → nixpkgs commit) and `packages.nixpkgs` (the cluster's revision) — so every change has history, undo and an
 * audit event (`config.changed`). Nodes converge to them: on connect and on every change of `packages.*` the master
 * queues one `package_sync` job per connected node of protocol ≥ 11, which sends `packages.converge` (the profiles of
 * projects that no longer want packages are emptied). A node with nothing to install is never asked to bootstrap Nix.
 * Failures open one `node` inbox item per node and package.
 */
import {
  NIX_ATTR,
  NIXPKGS_REVISION,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type EventEnvelope,
  type JsonObject,
  type Node,
  type NodePackageProfileSpec,
  type PackageNodeState,
  type PackagesOverview,
  type Project,
} from '@vibem/shared';
import type { ConfigService } from '../config/index.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import type { NodeService } from '../nodes/index.js';
import { PACKAGES_PROTOCOL } from '../nodes/service.js';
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

/** `attr` → `attr@<commit>` when pinned to another revision than the cluster's. */
function withPins(attrs: readonly string[], pins: Readonly<Record<string, string>>, revision: string): string[] {
  return [...new Set(attrs)].map((a) => (pins[a] && pins[a] !== revision ? `${a}@${pins[a]}` : a));
}

/** What every node should hold: the shared profile and each live project's profile (only non-empty ones). */
export function desiredPackages(repos: Pick<Repositories, 'config' | 'projects'>): {
  revision: string;
  profiles: NodePackageProfileSpec[];
} {
  const g = globalPackages(repos);
  const profiles: NodePackageProfileSpec[] = [{ scope: 'shared', attrs: withPins(g.shared, g.pins, g.nixpkgs) }];
  for (const project of repos.projects.list()) {
    if (project.status === 'archived') continue;
    const p = projectPackages(repos, project);
    if (p?.project.length) {
      profiles.push({ scope: 'project', project_id: project.id, attrs: withPins(p.project, p.pins, g.nixpkgs) });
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
    const desired = desiredPackages(deps.repos);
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
      for (const f of p.failed) {
        log(`${where}: ${f.attr} failed: ${f.error}`);
        failed(deps, node, p, f.attr, f.error);
      }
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

function failed(deps: PackageJobDeps, node: Node, p: NodeProfile, attr: string, why: string): void {
  const project = p.project_id ? deps.repos.projects.get(p.project_id) : undefined;
  const title = `Package install failed: ${attr} on ${node.name}${project ? ` (${project.slug})` : ''}`;
  if (deps.repos.inbox.list({ status: 'open' }).some((i) => i.title === title)) return;
  const list = project ? `packages.project of ${project.slug}` : 'packages.shared';
  const item = deps.repos.inbox.create({
    project_id: project?.id ?? null,
    type: 'node',
    title,
    context:
      `Installing the Nix package \`${attr}\` (${list}) on ${node.name} failed: ${why.slice(0, 1500)}. Check the ` +
      `attribute name (\`vibem pkg search\`), remove it (\`vibem pkg rm ${attr}${project ? ` -p ${project.slug}` : ''}\`) ` +
      `or retry with \`vibem pkg sync\`.`,
    urgency: 'normal',
    created_by: 'system',
  });
  deps.events?.publish({
    type: 'inbox.created',
    actor: 'system',
    node_id: node.id,
    ...(project ? { project_id: project.id } : {}),
    summary: title,
    data: item as unknown as JsonObject,
  });
}

export interface PackageTriggerOptions {
  jobs: Pick<JobService, 'enqueue'>;
  nodes: Pick<NodeService, 'connectedNodes' | 'protocolOf'>;
  repos: Pick<Repositories, 'config' | 'projects'>;
}

/** Queues `package_sync` jobs on node connect and on changes of `packages.*` (any layer). */
export class PackageSyncTrigger {
  constructor(private readonly opts: PackageTriggerOptions) {}

  /** A node said hello: sync when anything is wanted (a node with nothing to do is not bothered). */
  onConnected(nodeId: string, force = false): void {
    if ((this.opts.nodes.protocolOf(nodeId) ?? 0) < PACKAGES_PROTOCOL) return;
    if (!force) {
      try {
        if (!wantsAnything(desiredPackages(this.opts.repos))) return;
      } catch {
        return; // invalid global config: the config API reports it
      }
    }
    this.opts.jobs.enqueue(packageSyncJob(nodeId, 'system'), { reuseActive: true });
  }

  onEvent(event: Pick<EventEnvelope, 'type' | 'data'>): void {
    if (event.type !== 'config.changed') return;
    const paths = (event.data as { paths?: unknown }).paths;
    const relevant = Array.isArray(paths) && paths.some((p) => typeof p === 'string' && /^packages(\.|$)/.test(p));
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
  const g = globalPackages(repos);
  const out = new Map<string, string[]>();
  const add = (attr: string, scope: string, pins: Readonly<Record<string, string>>) => {
    if (pins[attr]) return;
    out.set(attr, [...(out.get(attr) ?? []), scope]);
  };
  for (const a of g.shared) add(a, 'shared', g.pins);
  for (const project of repos.projects.list()) {
    if (project.status === 'archived') continue;
    const p = projectPackages(repos, project);
    for (const a of new Set(p?.project ?? [])) add(a, `project:${project.slug}`, p?.pins ?? {});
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

export interface PackageServiceOptions {
  repos: Pick<Repositories, 'config' | 'projects'>;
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
    const scoped = project ? projectPackages(this.opts.repos, project) : g;
    const wanted = project ? [...(scoped?.project ?? [])] : [...g.shared];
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
        nodes.push({
          ...base,
          state: missing.length ? 'pending' : 'ok',
          bootstrapped: listed.bootstrapped ?? null,
          installed,
          missing,
          error: null,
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
      pins: { ...(scoped?.pins ?? g.pins) },
      agent_policy: scoped?.agent_policy ?? g.agent_policy,
      wanted,
      nodes,
    };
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
      const { job } = jobs.enqueue(nixpkgsIndexJob(g.channel, g.nixpkgs, 'system'), { reuseActive: true });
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

  private requireIndex(): NixpkgsIndex {
    if (!this.opts.index) throw new HttpError(503, 'unavailable', 'nixpkgs search is not available on this master');
    return this.opts.index;
  }

  remove(attrs: readonly string[], projectRef: string | undefined, actor: string): { scope: string; wanted: string[] } {
    const drop = new Set(attrs);
    return this.edit(attrs, projectRef, actor, (list) => list.filter((a) => !drop.has(a)));
  }

  /** Pins a package to a nixpkgs commit (global), or unpins it (`revision` null). */
  pin(attr: string, revision: string | null, actor: string): { pins: Record<string, string> } {
    checkAttr(attr);
    if (revision !== null && !NIXPKGS_REVISION.test(revision)) {
      throw new HttpError(400, 'validation_failed', 'revision must be a 40-hex nixpkgs commit', [
        { path: 'body.revision', message: 'expected a 40-hex nixpkgs commit' },
      ]);
    }
    this.opts.config.patchGlobal({ packages: { pins: { [attr]: revision } } }, actor);
    return { pins: { ...globalPackages(this.opts.repos).pins } };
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
        jobs.enqueue(kind === 'sync' ? packageSyncJob(n.id, actor) : packageGcJob(n.id, actor), { reuseActive: true })
          .job.id,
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
