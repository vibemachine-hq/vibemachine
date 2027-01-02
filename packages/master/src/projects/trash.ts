/**
 * Delete project with a trash (decision 65, task 452). Owner only. `DELETE /projects/:id` (the owner types the slug or
 * name) moves the project to the trash: status `deleted`, hidden from `GET /projects`, no runs/chats/schedules, every
 * write refused — restorable with `POST /projects/:id/restore` until `purge_at` (`trash.retention_days`, default 7).
 * Then (or at once with `POST /projects/:id/purge`) the `project_purge` job removes it for good, step by step and
 * idempotently (a failed attempt is retried and skips what is gone):
 *   1. repos VibeMachine created on its git provider (unless kept) — external remotes are never deleted, only unlinked;
 *   2. node data on every node (workspaces, mirrors, caches, browser profiles, Nix profile, containers/images/volumes);
 *   3. master files: artifacts, transcripts, project files, the mirror cache;
 *   4. secrets used only by this project (and its deploy key); shared ones lose the project;
 *   5. database rows (the project row cascades to repos, tasks, milestones, runs, inbox, memory, prompts, schedules,
 *      automations, artifacts, skills; project-only MCP entries and entity history are removed); tasks of other
 *      projects that wait on its requests are released first.
 * Activity events and usage buckets stay (audit and cost history). Events: `project.deleted`, `project.restored`,
 * `project.purged`.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CONFIG,
  resolveConfig,
  type ConfigOverrides,
  type DeletionPlan,
  type DeletionPlanRepo,
  type JsonObject,
  type Project,
  type ProjectDelete,
} from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import type { ProjectDeletionRecord } from '../db/schema.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import { providerRepoName, type GitProvider } from '../git/index.js';
import { repoGit, type ProjectGit, type RepoHostRef } from '../git/providers.js';
import { deployKeySecret } from '../git/ssh.js';
import type { JobRunner, JobService } from '../jobs/index.js';
import { isLimitKept } from '../runs/limit-resume.js';

export const PROJECT_PURGE_JOB = 'project_purge';
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_RUN_STATUSES = ['queued', 'starting', 'running'] as const;

/** What the purge removes on the nodes, listed in the plan. */
export const NODE_DATA = [
  'workspaces and repo mirrors',
  'caches',
  'project files',
  'browser profiles',
  'Nix project profile',
  'containers, images and volumes',
];

/** Removes a project's data on every node; returns one line per node (task 452). */
export type NodePurge = (project: Pick<Project, 'id' | 'slug'>) => Promise<string[]>;

type Repos = Pick<
  Repositories,
  | 'projects'
  | 'repos'
  | 'runs'
  | 'tasks'
  | 'milestones'
  | 'memory'
  | 'inbox'
  | 'artifacts'
  | 'automations'
  | 'skills'
  | 'secrets'
  | 'events'
  | 'config'
  | 'mcpCatalog'
  | 'history'
>;

export interface ProjectTrashOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Repos };
  git: GitProvider;
  gitFor?: ProjectGit;
  events?: EventBus;
  jobs?: Pick<JobService, 'enqueue'>;
  /** Master data dir (mirror cache). */
  dataDir?: string;
  /** Artifact files (removes file + row). */
  artifacts?: { delete(id: string, actor: string): Promise<void> };
  /** Transcript files of runs. */
  transcripts?: { remove(runId: string): void };
  /** Project files on the master (VM-3075). */
  projectFiles?: { purge(projectId: string): Promise<void> };
  nodePurge?: NodePurge;
  /** Settles what tasks of other projects lose with the project's tasks (TaskService.projectPurged, VM-2360). */
  tasksPurged?: (project: Pick<Project, 'id' | 'name'>) => void;
  now?: () => number;
}

export class ProjectTrash {
  private readonly now: () => number;

  constructor(private readonly opts: ProjectTrashOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get repos(): Repos {
    return this.opts.db.repos;
  }

  private git(repo: RepoHostRef): GitProvider {
    return this.opts.gitFor ? repoGit(this.opts.gitFor, repo) : this.opts.git;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  retentionDays(): number {
    try {
      const global = this.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config.trash.retention_days;
    } catch {
      return DEFAULT_CONFIG.trash.retention_days;
    }
  }

  /**
   * Provider repo names VibeMachine created for the project: the `provisioned` names of `project.created` and the
   * repos of `repo.created` events with `provisioned: true`. Without such an event (e.g. events past retention) a repo
   * counts as external and is only unlinked — never delete what VibeMachine cannot show it created.
   */
  private provisioned(projectId: string): { names: Set<string>; repoIds: Set<string> } {
    const names = new Set<string>();
    const repoIds = new Set<string>();
    for (const e of this.repos.events.list({ project_id: projectId, types: ['project.created', 'repo.created'] })) {
      const data = (e.data ?? {}) as { provisioned?: unknown; repo?: { id?: unknown } };
      if (e.type === 'project.created' && Array.isArray(data.provisioned)) {
        for (const n of data.provisioned) if (typeof n === 'string') names.add(n.toLowerCase());
      }
      if (e.type === 'repo.created' && data.provisioned === true && typeof data.repo?.id === 'string') {
        repoIds.add(data.repo.id);
      }
    }
    return { names, repoIds };
  }

  private async repoPlan(project: Project, keep: ReadonlySet<string>): Promise<DeletionPlanRepo[]> {
    const made = this.provisioned(project.id);
    const out: DeletionPlanRepo[] = [];
    for (const repo of this.repos.repos.list(project.id)) {
      const git = this.git(repo);
      let providerRepo: string | null = null;
      if (repo.remote && git.capabilities.repos) {
        try {
          providerRepo = await providerRepoName(git, repo.remote);
        } catch {
          providerRepo = null;
        }
      }
      const created =
        providerRepo !== null && (made.repoIds.has(repo.id) || made.names.has(providerRepo.toLowerCase()));
      out.push({
        id: repo.id,
        name: repo.name,
        remote: repo.remote,
        action: created ? (keep.has(repo.id) ? 'keep' : 'delete') : 'unlink',
        provider_repo: created ? providerRepo : null,
      });
    }
    return out;
  }

  /** Secrets used only by this project (removed at purge), plus its deploy key. */
  private ownSecrets(projectId: string): string[] {
    const names = this.repos.secrets
      .listForProject(projectId)
      .filter((s) => s.project_ids.length === 1)
      .map((s) => s.name);
    const key = deployKeySecret(projectId);
    if (this.repos.secrets.get(key) && !names.includes(key)) names.push(key);
    return names.sort();
  }

  private counts(projectId: string): Record<string, number> {
    const r = this.repos;
    return {
      tasks: r.tasks.list(projectId).length,
      milestones: r.milestones.list(projectId).length,
      runs: r.runs.list({ project_id: projectId }).length,
      memory: r.memory.list(projectId).length,
      inbox_items: r.inbox.list({ project_id: projectId }).length,
      artifacts: r.artifacts.list({ project_id: projectId }).length,
      // Lists of automations and skills include global ones: count the project's own.
      automations: r.automations.list({ project_id: projectId }).filter((a) => a.project_id === projectId).length,
      skills: r.skills.list({ project_id: projectId }).filter((x) => x.project_id === projectId).length,
    };
  }

  /** Runs that must end first: live ones and work runs kept on a usage limit, which would resume (VM-2331). */
  private liveRuns(projectId: string): number {
    return this.repos.runs
      .list({ project_id: projectId })
      .filter((r) => (LIVE_RUN_STATUSES as readonly string[]).includes(r.status) || isLimitKept(r)).length;
  }

  async plan(project: Project, keepNames: readonly string[] = []): Promise<DeletionPlan> {
    const keep = this.keepIds(project, keepNames);
    return {
      project_id: project.id,
      slug: project.slug,
      name: project.name,
      repos: await this.repoPlan(project, keep),
      db: this.counts(project.id),
      secrets: this.ownSecrets(project.id),
      node_data: NODE_DATA,
      retention_days: this.retentionDays(),
      live_runs: this.liveRuns(project.id),
    };
  }

  private keepIds(project: Project, names: readonly string[]): Set<string> {
    const repos = this.repos.repos.list(project.id);
    const ids = new Set<string>();
    for (const n of names) {
      const repo = repos.find((r) => r.name.toLowerCase() === n.toLowerCase() || r.id === n);
      if (!repo)
        throw new HttpError(400, 'validation_failed', `keep_repos: ${n.slice(0, 64)} is not a repo of this project`);
      ids.add(repo.id);
    }
    return ids;
  }

  /** Moves the project to the trash (owner only; the route guard enforces it). */
  delete(project: Project, input: ProjectDelete, actor: string): Project {
    if (project.internal) throw HttpError.conflict('the global controller project cannot be deleted');
    if (project.status === 'deleted') {
      throw new HttpError(409, 'invalid_transition', 'the project is already in the trash', { from: 'deleted' });
    }
    const typed = input.confirm.trim();
    if (typed !== project.slug && typed !== project.name) {
      throw new HttpError(400, 'validation_failed', 'type the project slug or name to confirm', [
        { path: 'body.confirm', message: `expected "${project.slug}" or the project name` },
      ]);
    }
    const live = this.liveRuns(project.id);
    if (live > 0) {
      throw HttpError.conflict(`the project has ${live} live run(s); stop them first`, { reason: 'live_runs', live });
    }
    const keep = [...this.keepIds(project, input.keep_repos ?? [])];
    const at = this.now();
    const deletedAt = new Date(at).toISOString();
    const purgeAt = new Date(at + this.retentionDays() * DAY_MS).toISOString();
    const deletion: ProjectDeletionRecord = { previous_status: project.status, by: actor, keep_repo_ids: keep };
    return this.atomic(() => {
      const updated =
        this.repos.projects.update(project.id, {
          status: 'deleted',
          deleted_at: deletedAt,
          purge_at: purgeAt,
          deletion,
        }) ?? project;
      this.opts.events?.publish({
        type: 'project.deleted',
        project_id: project.id,
        actor,
        summary: `project ${project.name} moved to the trash (purged after ${purgeAt.slice(0, 10)})`,
        data: { from: project.status, purge_at: purgeAt, keep_repos: keep },
      });
      return updated;
    });
  }

  restore(project: Project, actor: string): Project {
    if (project.status !== 'deleted') {
      throw new HttpError(409, 'invalid_transition', `cannot restore a project that is ${project.status}`, {
        from: project.status,
      });
    }
    if (this.purging(project.id)) throw HttpError.conflict('the project is being purged', { reason: 'purging' });
    const previous = this.repos.projects.deletion(project.id)?.previous_status ?? 'paused';
    const to = previous === 'deleted' ? 'paused' : previous;
    return this.atomic(() => {
      const updated =
        this.repos.projects.update(project.id, { status: to, deleted_at: null, purge_at: null, deletion: null }) ??
        project;
      this.opts.events?.publish({
        type: 'project.restored',
        project_id: project.id,
        actor,
        summary: `project ${project.name} restored from the trash (${to})`,
        data: { to },
      });
      return updated;
    });
  }

  private purging(projectId: string): boolean {
    return this.purgeJobs.has(projectId);
  }

  private readonly purgeJobs = new Set<string>();

  /** Queues the purge job (idempotent: one per project). */
  purge(project: Project, actor: string): { job_id: string } {
    if (project.status !== 'deleted') {
      throw new HttpError(409, 'invalid_transition', 'only a project in the trash can be purged', {
        from: project.status,
      });
    }
    if (!this.opts.jobs) throw new HttpError(503, 'unavailable', 'jobs are not available');
    const { job } = this.opts.jobs.enqueue({
      kind: PROJECT_PURGE_JOB,
      scope: 'project',
      project_id: project.id,
      key: `${PROJECT_PURGE_JOB}:${project.id}`,
      params: { project_id: project.id },
      created_by: actor,
    });
    return { job_id: job.id };
  }

  /** Hourly: queues the purge of every trashed project whose `purge_at` passed. */
  sweep(): number {
    const now = new Date(this.now()).toISOString();
    let n = 0;
    for (const p of this.repos.projects.list({ status: 'deleted' })) {
      if (p.purge_at && p.purge_at <= now) {
        this.purge(p, 'system');
        n++;
      }
    }
    return n;
  }

  /** The `project_purge` job: every step skips what is already gone, so a retry continues where it failed. */
  runner(): JobRunner {
    return async ({ params, log, progress, signal }) => {
      const projectId = String(params.project_id ?? '');
      const project = this.repos.projects.get(projectId);
      if (!project) {
        log('the project is gone already');
        return { purged: true };
      }
      if (project.status !== 'deleted') throw new Error(`project ${project.slug} is ${project.status}, not deleted`);
      this.purgeJobs.add(projectId);
      try {
        return await this.purgeNow(project, { log, progress, signal });
      } finally {
        this.purgeJobs.delete(projectId);
      }
    };
  }

  private async purgeNow(
    project: Project,
    ctx: { log(l: string): void; progress(p: number, m?: string): void; signal: AbortSignal },
  ): Promise<JsonObject> {
    const { log, progress, signal } = ctx;
    const record = this.repos.projects.deletion(project.id);
    const keep = new Set(record?.keep_repo_ids ?? []);
    const result: Record<string, unknown> = {};

    progress(5, 'git provider repos');
    const repos = await this.repoPlan(project, keep);
    const deleted: string[] = [];
    for (const r of repos) {
      signal.throwIfAborted();
      if (r.action === 'delete' && r.provider_repo) {
        const row = this.repos.repos.get(r.id);
        await this.git({ project_id: project.id, host: row?.host ?? null }).deleteRepo(r.provider_repo);
        deleted.push(r.provider_repo);
        log(`provider repo ${r.provider_repo} deleted`);
      } else {
        log(`repo ${r.name}: ${r.action === 'keep' ? 'kept on the provider' : 'external remote, unlinked'}`);
      }
    }
    result.repos_deleted = deleted;
    result.repos_kept = repos.filter((r) => r.action !== 'delete').map((r) => r.name);

    progress(30, 'node data');
    if (this.opts.nodePurge) {
      const lines = await this.opts.nodePurge(project);
      for (const l of lines) log(l);
      result.nodes = lines;
    } else {
      log('no node registry: node data is left to disk GC');
    }

    progress(55, 'master files');
    signal.throwIfAborted();
    let artifacts = 0;
    for (const a of this.repos.artifacts.list({ project_id: project.id })) {
      if (this.opts.artifacts) await this.opts.artifacts.delete(a.id, 'system');
      artifacts++;
    }
    await this.opts.projectFiles?.purge(project.id);
    const runs = this.repos.runs.list({ project_id: project.id });
    for (const run of runs) this.opts.transcripts?.remove(run.id);
    if (this.opts.dataDir) {
      for (const r of this.repos.repos.list(project.id)) {
        for (const cache of ['mirror-cache', 'publish-cache']) {
          rmSync(join(this.opts.dataDir, cache, `${r.id}.git`), { recursive: true, force: true });
        }
      }
    }
    log(`artifacts removed: ${artifacts}; transcripts removed: ${runs.length}`);

    progress(75, 'secrets');
    const own = this.ownSecrets(project.id);
    for (const name of own) this.repos.secrets.delete(name);
    for (const s of this.repos.secrets.listForProject(project.id)) {
      this.repos.secrets.setProjects(
        s.name,
        s.project_ids.filter((id) => id !== project.id),
      );
    }
    if (own.length) log(`secrets removed: ${own.join(', ')}`);
    result.secrets_removed = own;

    progress(90, 'database');
    const counts = this.counts(project.id);
    this.atomic(() => {
      for (const m of this.repos.mcpCatalog.list()) {
        if (m.scope === 'project' && m.project_id === project.id) this.repos.mcpCatalog.delete(m.name);
      }
      this.opts.tasksPurged?.(project);
      this.repos.projects.delete(project.id);
      this.repos.history.purgeProject(project.id);
      this.opts.events?.publish({
        type: 'project.purged',
        project_id: project.id,
        actor: 'system',
        summary: `project ${project.name} purged`,
        data: { slug: project.slug, repos_deleted: deleted, removed: counts },
      });
    });
    log(`database rows removed: ${JSON.stringify(counts)}`);
    result.removed = counts;
    progress(100, 'purged');
    return result as JsonObject;
  }
}
