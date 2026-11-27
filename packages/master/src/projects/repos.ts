/**
 * Repos of a project (SPEC §4.2, API.md "Projects"): list/add/update/remove with the same rules as project
 * creation — exactly one workspace repo at ".", unique names, non-overlapping paths, reference repos need a remote.
 * A code repo added without a remote is created in the git provider; removing a repo never deletes the remote.
 */
import type { Project, Repo, RepoCreate, RepoPatch } from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import type { ProjectGit } from '../git/providers.js';
import { createProjectRemote, protectRepoBranches, RESERVED_REPO_SUFFIX, type GitProvider } from '../git/index.js';
import {
  checkMirrorCredentials,
  checkRepoCredential,
  providerHttpError,
  refuseProviderRemote,
  REPO_NAME_PATTERN,
  repoPathProblem,
  type SecretLookup,
  trustedRepoActor,
} from './service.js';

export interface RepoServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Pick<Repositories, 'projects' | 'repos'> };
  git: GitProvider;
  /** Providers per project (decision 59, task 411); without it every project uses `git`. */
  gitFor?: ProjectGit;
  events?: EventBus;
  /** Background failures (branch protection after a branch change, task 287). */
  log?: (msg: string) => void;
  /** Vault lookup for `credential` (task 332); without it the name is not checked. */
  secrets?: SecretLookup;
}

type RepoCreateInput = Omit<RepoCreate, 'role'> & { role?: RepoCreate['role'] };

export class RepoService {
  constructor(private readonly opts: RepoServiceOptions) {}

  /** The provider hosting a project's repos (task 411). */
  private git(projectId: string): GitProvider {
    return this.opts.gitFor?.forProject(projectId) ?? this.opts.git;
  }

  private get repos() {
    return this.opts.db.repos.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  list(project: Project): Repo[] {
    return this.repos.list(project.id);
  }

  /** By name (case-insensitive) or ULID; 404 when the project has no such repo. */
  load(project: Project, ref: string): Repo {
    const repo =
      this.repos.list(project.id).find((r) => r.id === ref || r.name.toLowerCase() === ref.toLowerCase()) ?? undefined;
    if (!repo) throw HttpError.notFound('repo not found');
    return repo;
  }

  async create(project: Project, input: RepoCreateInput, actor: string): Promise<Repo> {
    const role = input.role ?? 'code';
    const existing = this.repos.list(project.id);
    if (role === 'workspace') {
      throw new HttpError(400, 'validation_failed', 'a project has exactly one workspace repo');
    }
    this.checkName(input.name, existing);
    const path = input.path ?? input.name;
    this.checkPath(path, existing);
    if (role === 'reference' && !input.remote) {
      throw new HttpError(400, 'validation_failed', 'a reference repo needs a remote');
    }
    checkRepoCredential(input.credential, input.remote, this.opts.secrets);
    checkMirrorCredentials(input.mirrors, this.opts.secrets);
    const git = this.git(project.id);
    await refuseProviderRemote(input.remote, actor, git);
    const provision = !input.remote && git.capabilities.repos;
    // Row first (name/path reserved), then the provider; a provider failure removes the row again. Provider access
    // (run tokens, provider merges) only for repos the provider provisions or the owner points at (task 414).
    const repo = this.repos.create({
      ...stripUndefined({ ...input, role, path }),
      project_id: project.id,
      provider_access: provision || (Boolean(input.remote) && trustedRepoActor(actor)),
    });
    let remote = input.remote ?? '';
    if (provision) {
      try {
        const created = await createProjectRemote(git, project.slug, repo.name, {
          description: `${project.name} — ${role} repo (VibeMachine)`,
          defaultBranch: repo.default_branch,
        });
        remote = created.cloneUrl;
        await protectRepoBranches(git, { ...repo, remote }, created.name).catch((err: unknown) =>
          this.opts.log?.(`branch protection of ${created.name} failed: ${(err as Error).message}`),
        );
      } catch (err) {
        this.repos.delete(repo.id);
        throw providerHttpError(err);
      }
    }
    return this.atomic(() => {
      const saved =
        (remote !== repo.remote ? this.repos.update(repo.id, { remote, provider_access: true }) : repo) ?? repo;
      this.opts.events?.publish({
        type: 'repo.created',
        project_id: project.id,
        actor,
        summary: `repo ${saved.name} (${saved.role}) added to ${project.name}${provision ? ' and created in the git provider' : ''}`,
        data: { repo: saved, provisioned: provision },
      });
      return saved;
    });
  }

  update(project: Project, repo: Repo, patch: RepoPatch, actor: string): Repo {
    const others = this.repos.list(project.id).filter((r) => r.id !== repo.id);
    const values = stripUndefined(patch);
    if (values.name !== undefined && values.name !== repo.name) this.checkName(values.name, others);
    if (values.path !== undefined && values.path !== repo.path) {
      if (repo.role === 'workspace') {
        throw new HttpError(400, 'validation_failed', 'the workspace repo is mounted at "."');
      }
      this.checkPath(values.path, others);
    }
    if (repo.role === 'reference' && values.remote === '') {
      throw new HttpError(400, 'validation_failed', 'a reference repo needs a remote');
    }
    if (values.mirrors !== undefined) checkMirrorCredentials(values.mirrors, this.opts.secrets);
    if (values.credential !== undefined || values.remote !== undefined) {
      checkRepoCredential(
        values.credential === undefined ? repo.credential : values.credential,
        values.remote ?? repo.remote,
        values.credential === undefined ? undefined : this.opts.secrets,
      );
    }
    const fields = Object.keys(values).filter(
      (k) => JSON.stringify(values[k as keyof typeof values]) !== JSON.stringify(repo[k as keyof Repo]),
    );
    if (fields.length === 0) return repo;
    // A new remote is the owner's (controllers cannot change it, task 337): it carries provider access (task 414).
    const access = fields.includes('remote') ? { provider_access: trustedRepoActor(actor) } : {};
    const result = this.atomic(() => {
      const updated = this.repos.update(repo.id, { ...values, ...access }) ?? repo;
      this.opts.events?.publish({
        type: 'repo.updated',
        project_id: project.id,
        actor,
        summary: `repo ${updated.name} of ${project.name} updated (${fields.join(', ')})`,
        data: { repo: updated, fields },
      });
      return updated;
    });
    // New branches (or a new hosted remote) get the protection too (task 287), in the background.
    if (result.provider_access && fields.some((f) => f === 'default_branch' || f === 'merge_to' || f === 'remote')) {
      void protectRepoBranches(this.git(result.project_id), result).catch((err: unknown) =>
        this.opts.log?.(`branch protection of ${result.name} failed: ${(err as Error).message}`),
      );
    }
    return result;
  }

  delete(project: Project, repo: Repo, actor: string): void {
    if (repo.role === 'workspace') {
      throw new HttpError(409, 'conflict', 'the workspace repo cannot be removed (a project has exactly one)');
    }
    this.atomic(() => {
      this.repos.delete(repo.id);
      this.opts.events?.publish({
        type: 'repo.deleted',
        project_id: project.id,
        actor,
        summary: `repo ${repo.name} removed from ${project.name} (the remote is kept)`,
        data: { id: repo.id, name: repo.name, remote: repo.remote },
      });
    });
  }

  private checkName(name: string, existing: readonly Repo[]): void {
    if (!REPO_NAME_PATTERN.test(name)) {
      throw new HttpError(400, 'validation_failed', 'repo name must be letters, digits, ".", "_" or "-"');
    }
    if (RESERVED_REPO_SUFFIX.test(name)) {
      throw new HttpError(400, 'validation_failed', 'repo name must not end in .git, .wiki, .rss or .atom');
    }
    if (existing.some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      throw HttpError.conflict(`the project already has a repo named ${name}`);
    }
  }

  private checkPath(path: string, existing: readonly Repo[]): void {
    const problem = repoPathProblem(
      path,
      existing.filter((r) => r.role !== 'workspace').map((r) => r.path),
    );
    if (problem) throw new HttpError(400, 'validation_failed', problem);
  }
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
