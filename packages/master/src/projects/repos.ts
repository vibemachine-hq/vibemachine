/**
 * Repos of a project (SPEC §4.2, API.md "Projects"): list/add/update/remove with the same rules as project
 * creation — exactly one workspace repo at ".", unique names, non-overlapping paths, reference repos need a remote.
 * A code repo added without a remote is created in the git provider; removing a repo never deletes the remote.
 */
import type {
  GitIdentity,
  GitLink,
  Project,
  Repo,
  RepoCreate,
  RepoPatch,
  RepoPushToken,
  RepoPushTokenDelete,
  TrackerSource,
} from '@vibem/shared';
import type { ResolvedRepoInput } from './repo-secrets.js';

/** Token label of the owner's push token (task 330); distinct from the run tokens of the same machine account. */
const PUSH_TOKEN_NAME = 'vibem-owner-push';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import { repoGit, type ProjectGit, type RepoHostRef } from '../git/providers.js';
import { resolveProviderRef, type RefProvider } from '../git/provider-ref.js';
import type { RemoteInfo } from '../git/poll.js';
import { cloneHostProblem } from '../git/clone-host.js';
import { dropLinks, sameRepository } from '../git/links.js';
import { GitProviderError } from '../git/provider.js';
import { sshRemote } from '../git/ssh.js';
import type { ServiceProbe } from '../outages/probe.js';
import { trackerRepo } from '../integrations/tracker-scope.js';
import type { TaskService } from '../tasks/service.js';
import {
  createProjectRemote,
  protectRepoBranches,
  remoteRepoName,
  RESERVED_REPO_SUFFIX,
  type GitProvider,
} from '../git/index.js';
import { maskUrlSecrets } from '../server-environment.js';
import {
  checkMirrorCredentials,
  checkRepoCredential,
  providerHosts,
  providerHttpError,
  refuseProviderRemote,
  REPO_NAME_PATTERN,
  repoPathProblem,
  type SecretLookup,
  trustedRepoActor,
} from './service.js';

export interface RepoServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'projects' | 'repos'> & Partial<Pick<Repositories, 'gitLinks' | 'tasks' | 'inbox'>>;
  };
  git: GitProvider;
  /** Providers per project (decision 59, task 411) and repo (VM-3117); without it every project uses `git`. */
  gitFor?: ProjectGit;
  /**
   * The git integration a new repo asks for (VM-3117): its `repos.host` name and provider; throws when the project may
   * not use it. Absent = this master has no integrations.
   */
  host?: (ref: string, projectId: string) => Promise<{ name: string; git: GitProvider }>;
  /** Asks whether the clone host of a repo on a git host answers (VM-3176); absent = not checked. */
  probe?: ServiceProbe;
  events?: EventBus;
  /** Background failures (branch protection after a branch change, task 287). */
  log?: (msg: string) => void;
  /** Vault lookup for `credential` (task 332); without it the name is not checked. */
  secrets?: SecretLookup;
  /** The project's commit identity (task VM-1337, config `git.identity`): folder imports commit and merge as it. */
  identity?: (projectId: string) => GitIdentity;
  /** Tasks waiting for a pull request of a repo's old remote go back to ready (VM-2312); without it they stay. */
  tasks?: Pick<TaskService, 'act'>;
  /** The project's issue tracker (VM-846): its issue links do not depend on the remote unless its scope does. */
  trackerFor?: (projectId: string) => Promise<TrackerSource | null>;
  /** Whether the project has such a tracker; it may be unusable just now (VM-2319). */
  hasTracker?: (projectId: string) => boolean;
  /**
   * What a remote has (task VM-69: default branch from its HEAD, warnings for an empty remote or a missing branch);
   * null when it cannot be read (ssh, no access, unreachable). `credential` is the repo's vault secret name;
   * `provider` = the remote came from a provider ref (the provider's credential may be used).
   */
  inspectRemote?: (input: {
    projectId: string;
    remote: string;
    credential: string | null;
    provider: boolean;
    host?: string | null;
  }) => Promise<RemoteInfo | null>;
}

type RepoWarning = NonNullable<Repo['warnings']>[number];

/** Warnings for a repo whose remote lacks what runs need (task VM-69). */
export function remoteWarnings(
  info: RemoteInfo | null,
  repo: Pick<Repo, 'role' | 'default_branch' | 'merge_to'>,
): RepoWarning[] {
  if (!info) return [];
  if (Object.keys(info.heads).length === 0) {
    return [
      {
        code: 'remote_empty',
        message:
          repo.role === 'reference'
            ? 'the remote is empty: runs see an empty directory until it has a ' + repo.default_branch + ' branch'
            : `the remote is empty: the first run starts without history and its merge creates ${repo.merge_to}`,
      },
    ];
  }
  const branch = repo.role === 'reference' ? repo.default_branch : repo.merge_to;
  if (info.heads[branch]) return [];
  return [
    {
      code: 'branch_missing',
      message: `the remote has no ${branch} branch (it has ${Object.keys(info.heads).slice(0, 5).join(', ')}): ${repo.role === 'reference' ? 'runs see an empty directory' : `the first run starts without history and its merge creates ${branch}`}`,
    },
  ];
}

/**
 * Where a remote's credential goes (VM-1380): `scheme://host:port` of an http(s) remote, `ssh://host:port` of an ssh
 * one (any spelling), null for anything else. Two remotes with the same origin get the same credential.
 */
export function remoteOrigin(remote: string | null | undefined): string | null {
  if (!remote) return null;
  const ssh = sshRemote(remote);
  if (ssh) return `ssh://${ssh.host.toLowerCase()}:${ssh.port}`;
  try {
    const url = new URL(remote.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
  } catch {
    return null;
  }
}

type RepoCreateInput = ResolvedRepoInput<Omit<RepoCreate, 'role'>> & { role?: RepoCreate['role'] };

export class RepoService {
  constructor(private readonly opts: RepoServiceOptions) {}

  /** The provider hosting a project's repos (task 411). */
  private git(projectId: string): GitProvider {
    return this.opts.gitFor?.forProject(projectId) ?? this.opts.git;
  }

  /** The provider hosting one repo (VM-3117). */
  private gitOf(repo: RepoHostRef): GitProvider {
    return this.opts.gitFor ? repoGit(this.opts.gitFor, repo) : this.opts.git;
  }

  /** The provider hosting one repo, for {@link RepoSettingsService}. */
  providerOf(repo: RepoHostRef): GitProvider {
    return this.gitOf(repo);
  }

  /** A provider as provider refs resolve against it (row name + instance, task VM-48). */
  private refProvider(project: Project, repo?: RepoHostRef): RefProvider {
    if (repo?.host) return { name: repo.host, git: this.gitOf(repo) };
    const git = this.git(project.id);
    return { name: project.git_provider ?? git.name, git };
  }

  /** Where a new repo is hosted (VM-3117): `host` is null on the project's own provider. */
  private async hostFor(project: Project, ref: string | undefined): Promise<{ host: string | null; git: GitProvider }> {
    if (ref === undefined) return { host: null, git: this.git(project.id) };
    if (!this.opts.host) throw HttpError.badRequest('this master has no git integrations', { field: 'host' });
    const { name, git } = await this.opts.host(ref, project.id);
    if (!git.capabilities.repos) {
      throw HttpError.badRequest(`the git integration ${name} cannot host repos`, { field: 'host' });
    }
    const own = this.opts.gitFor?.nameFor(project.id) ?? project.git_provider;
    return name === own ? { host: null, git } : { host: name, git };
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

  /** `trusted`: a controller under the `allow_all` preset adds it like the owner (task VM-290). */
  async create(project: Project, given: RepoCreateInput, actor: string, trusted = false): Promise<Repo> {
    const { host: hostRef, remote_name: remoteName, visibility, ...rest } = given;
    let input: Omit<RepoCreateInput, 'host' | 'remote_name' | 'visibility'> = rest;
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
    if (input.remote && (remoteName !== undefined || visibility !== undefined)) {
      const field = remoteName !== undefined ? 'remote_name' : 'visibility';
      throw HttpError.badRequest(`${field} is for a repo created at the host: leave out remote`, { field });
    }
    const { host, git } = await this.hostFor(project, hostRef);
    if (!input.remote && !git.capabilities.repos && (remoteName !== undefined || visibility !== undefined)) {
      throw HttpError.badRequest(`the project's git provider ${git.name} creates no repos: choose a host`, {
        field: 'host',
      });
    }
    checkIntegration(input, git, { tracker: this.opts.hasTracker?.(project.id) });
    await refuseProviderRemote(input.remote, actor, git, trusted);
    // Provider refs become the provider's clone URL before anything is saved (task VM-48).
    const givenRemote = input.remote;
    if (input.remote) {
      const provider = this.refProvider(project, { project_id: project.id, host });
      input = { ...input, remote: await resolveProviderRef(input.remote, provider) };
    }
    if (host && input.remote && !(await providerHosts(git, input.remote))) {
      throw HttpError.badRequest(`the git integration ${host} does not host ${maskUrlSecrets(input.remote)}`, {
        field: 'remote',
      });
    }
    // An existing remote: its HEAD names the default branch when none was given (task VM-69).
    const info = input.remote
      ? await this.inspect(project, input.remote, input.credential ?? null, input.remote !== givenRemote, host)
      : null;
    if (info?.head && input.default_branch === undefined) input = { ...input, default_branch: info.head };
    const provision = !input.remote && git.capabilities.repos;
    const bound =
      Boolean(input.remote) && trustedRepoActor(actor, trusted) && (await providerHosts(git, input.remote!));
    // Row first (name/path reserved), then the provider; a provider failure removes the row again. Provider access
    // (run tokens, provider merges) only for repos the provider provisions or the owner points at (task 414).
    const repo = this.repos.create({
      ...stripUndefined({ ...input, role, path }),
      project_id: project.id,
      host,
      provider_access: provision || bound,
      remote_trusted: provision || trustedRepoActor(actor, trusted),
      name_trusted: trustedRepoActor(actor, trusted),
    });
    let remote = input.remote ?? '';
    if (provision) {
      try {
        // A repo asked for at a host, by name or public is that one or none: never another name (VM-3117).
        const chosen = hostRef !== undefined || remoteName !== undefined || visibility !== undefined;
        const created = await createProjectRemote(
          git,
          project.slug,
          repo.name,
          {
            description: `${project.name} — ${role} repo (VibeMachine)`,
            defaultBranch: repo.default_branch,
            private: visibility !== 'public',
          },
          chosen ? (remoteName ?? remoteRepoName(project.slug, repo.name)) : undefined,
        );
        remote = created.cloneUrl;
        await protectRepoBranches(git, { ...repo, remote }, created.name).catch((err: unknown) =>
          this.opts.log?.(`branch protection of ${created.name} failed: ${(err as Error).message}`),
        );
      } catch (err) {
        this.repos.delete(repo.id);
        if (err instanceof GitProviderError && err.code === 'exists') {
          throw HttpError.conflict((providerHttpError(err) as Error).message, { field: 'remote_name' });
        }
        throw providerHttpError(err);
      }
    }
    const cloneHost = provision || bound || host ? await this.cloneHostWarning(git, remote, repo.name) : [];
    return this.atomic(() => {
      const saved =
        (remote !== repo.remote
          ? this.repos.update(repo.id, { remote, provider_access: true, remote_trusted: true })
          : repo) ?? repo;
      this.opts.events?.publish({
        type: 'repo.created',
        project_id: project.id,
        actor,
        summary: `repo ${saved.name} (${saved.role}) added to ${project.name}${provision ? ` and created ${visibility === 'public' ? 'as a public repo ' : ''}${host ? `on ${host}` : 'in the git provider'}` : ''}`,
        data: { repo: saved, provisioned: provision, ...(provision ? { visibility: visibility ?? 'private' } : {}) },
      });
      const warnings = [...cloneHost, ...remoteWarnings(info, saved)];
      return warnings.length ? { ...saved, warnings } : saved;
    });
  }

  /** The git host's clone URL does not answer from the master (VM-3176): git reads, pushes and runs would fail. */
  private async cloneHostWarning(git: GitProvider, remote: string, name: string): Promise<RepoWarning[]> {
    // The built-in server is this master itself.
    if (!this.opts.probe || git.name === 'builtin') return [];
    const problem = await cloneHostProblem({ provider: git.name, advertised: remote, probe: this.opts.probe });
    if (!problem) return [];
    const then = `then give the repo its new clone URL (vibem repo set ${name} --remote <url>)`;
    return [{ code: 'clone_host_unreachable', message: `${problem}; ${then}` }];
  }

  /** {@link RepoServiceOptions.inspectRemote}, never throwing (a check that fails adds nothing). */
  private async inspect(
    project: Project,
    remote: string,
    credential: string | null,
    provider: boolean,
    host: string | null,
  ): Promise<RemoteInfo | null> {
    if (!this.opts.inspectRemote) return null;
    return this.opts.inspectRemote({ projectId: project.id, remote, credential, provider, host }).catch(() => null);
  }

  async update(
    project: Project,
    repo: Repo,
    patch: ResolvedRepoInput<RepoPatch>,
    actor: string,
    trusted = false,
  ): Promise<Repo> {
    const others = this.repos.list(project.id).filter((r) => r.id !== repo.id);
    const values = stripUndefined(patch);
    // Provider refs become the provider's clone URL before anything is saved (task VM-48).
    const given = values.remote;
    if (values.remote) values.remote = await resolveProviderRef(values.remote, this.refProvider(project, repo));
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
    // A remote moved to another host drops the credential of the old one (VM-1380): it would be sent to the new host
    // on every fetch and push, and it would shadow the provider's access there. Setting one in the same call keeps it.
    const notes: RepoWarning[] = [];
    if (
      values.remote !== undefined &&
      values.credential === undefined &&
      repo.credential &&
      remoteOrigin(values.remote) !== remoteOrigin(repo.remote)
    ) {
      values.credential = null;
      notes.push({
        code: 'credential_dropped',
        message: `the credential ${repo.credential} belonged to ${remoteOrigin(repo.remote) ?? repo.remote} and was removed with the remote change: set one for the new host with credential (vibem repo set --credential) if it needs its own`,
      });
    }
    if (values.mirrors !== undefined) checkMirrorCredentials(values.mirrors, this.opts.secrets);
    checkIntegration(
      {
        integration: values.integration === undefined ? repo.integration : values.integration,
        issue_sync: values.issue_sync === undefined ? repo.issue_sync : values.issue_sync,
        credential: values.credential === undefined ? repo.credential : values.credential,
        remote: values.remote ?? repo.remote,
      },
      this.gitOf(repo),
      {
        changed: values.integration !== undefined || values.issue_sync !== undefined,
        issueSyncSet: values.issue_sync === true,
        tracker: this.opts.hasTracker?.(project.id),
      },
    );
    if (values.credential !== undefined || values.remote !== undefined) {
      checkRepoCredential(
        values.credential === undefined ? repo.credential : values.credential,
        values.remote ?? repo.remote,
        // A kept credential is checked again when the remote changes between http(s) and ssh (VM-833).
        values.credential !== undefined ||
          (values.remote !== undefined && !sshRemote(values.remote) !== !sshRemote(repo.remote))
          ? this.opts.secrets
          : undefined,
      );
    }
    const fields = Object.keys(values).filter(
      (k) => JSON.stringify(values[k as keyof typeof values]) !== JSON.stringify(repo[k as keyof Repo]),
    );
    // The owner setting the same remote again stands behind one a controller added (VM-2270).
    if (values.remote && !fields.includes('remote') && !repo.remote_trusted && trustedRepoActor(actor, trusted)) {
      fields.push('remote');
    }
    // The same for the name (VM-2272).
    if (values.name && !fields.includes('name') && !repo.name_trusted && trustedRepoActor(actor, trusted)) {
      fields.push('name');
    }
    if (fields.length === 0) return repo;
    const naming = fields.includes('name') ? { name_trusted: trustedRepoActor(actor, trusted) } : {};
    // A new remote is the owner's (controllers cannot change it, task 337): it carries provider access (task 414) when
    // the provider hosts it — never the provider's credential for another host (VM-1364).
    const access = fields.includes('remote')
      ? {
          provider_access:
            Boolean(values.remote) &&
            trustedRepoActor(actor, trusted) &&
            (await providerHosts(this.gitOf(repo), values.remote!)),
          remote_trusted: Boolean(values.remote) && trustedRepoActor(actor, trusted),
        }
      : {};
    // Pull request and issue links name objects of the old repository by number (VM-2312): they go with it.
    const stale = fields.includes('remote')
      ? await this.staleLinks(repo, values.remote ?? '', access.provider_access === true)
      : () => [];
    let dropped: ReturnType<typeof dropLinks> = { removed: 0, reopened: [] };
    const result = this.atomic(() => {
      const updated = this.repos.update(repo.id, { ...values, ...access, ...naming }) ?? repo;
      dropped = dropLinks(
        {
          repos: this.opts.db.repos,
          ...(this.opts.tasks ? { tasks: this.opts.tasks } : {}),
          ...(this.opts.events ? { events: this.opts.events } : {}),
          log: (msg, data) => this.opts.log?.(`${msg}: ${JSON.stringify(data ?? {})}`),
        },
        updated,
        stale(),
      );
      this.opts.events?.publish({
        type: 'repo.updated',
        project_id: project.id,
        actor,
        summary: `repo ${updated.name} of ${project.name} updated (${fields.join(', ')})`,
        data: { repo: updated, fields, ...(dropped.removed ? { links_removed: dropped.removed } : {}) },
      });
      return updated;
    });
    if (dropped.removed) {
      const keys = dropped.reopened.map((t) => t.key);
      notes.push({
        code: 'links_dropped',
        message:
          `${dropped.removed} pull request and issue link${dropped.removed === 1 ? '' : 's'} of the old repository ` +
          `${dropped.removed === 1 ? 'was' : 'were'} removed: the numbers name other objects in the new one` +
          (keys.length
            ? `; back to ready because their pull request is no longer followed: ${keys.slice(0, 20).join(', ')}${keys.length > 20 ? ` and ${keys.length - 20} more` : ''}`
            : ''),
      });
    }
    // New branches (or a new hosted remote) get the protection too (task 287), in the background.
    if (result.provider_access && fields.some((f) => f === 'default_branch' || f === 'merge_to' || f === 'remote')) {
      void protectRepoBranches(this.gitOf(result), result).catch((err: unknown) =>
        this.opts.log?.(`branch protection of ${result.name} failed: ${(err as Error).message}`),
      );
    }
    // A changed remote or branch: say what the remote lacks (task VM-69).
    if (result.remote && fields.some((f) => f === 'default_branch' || f === 'merge_to' || f === 'remote')) {
      const info = await this.inspect(
        project,
        result.remote,
        result.credential,
        given !== undefined && values.remote !== given,
        result.host ?? null,
      );
      notes.push(...remoteWarnings(info, result));
    }
    return notes.length ? { ...result, warnings: notes } : result;
  }

  /**
   * The links a remote change leaves without their repository (VM-2312), read in the change's transaction: all of them,
   * none when the provider says it is the same repository (renamed, another spelling). Issue links of the project's
   * tracker stay while the tracker's scope for the repo stays; a tracker that cannot be asked keeps them.
   */
  private async staleLinks(repo: Repo, remote: string, hosted: boolean): Promise<() => GitLink[]> {
    const { gitLinks } = this.opts.db.repos;
    if (!gitLinks?.list({ repo_id: repo.id }).length) return () => gitLinks?.list({ repo_id: repo.id }) ?? [];
    const git = this.gitOf(repo);
    try {
      const same = await sameRepository(hosted ? git : { getRepo: () => Promise.resolve(null) }, repo.remote, remote);
      if (same) return () => [];
    } catch (err) {
      throw providerHttpError(err);
    }
    let keepIssues = false;
    try {
      const tracker = await this.opts.trackerFor?.(repo.project_id);
      if (tracker) {
        const project = this.opts.db.repos.projects.get(repo.project_id);
        const scope = (r: string) => tracker.scope({ ...trackerRepo(project, repo), remote: r });
        const now = scope(repo.remote);
        // An unconfirmed name hides the scope for now; the links are its issues again once the owner confirms it.
        keepIssues = now.unconfirmed || (now.scope !== null && now.scope === scope(remote).scope);
      }
    } catch {
      keepIssues = true;
    }
    return () => gitLinks.list({ repo_id: repo.id, ...(keepIssues ? { kind: 'pull_request' as const } : {}) });
  }

  /**
   * A write token of the project's machine account (principal = slug) for one repo on its provider, for the owner's
   * own push (folder import, task 330). Only repos the provider hosts for the project (`provider_access`); the token is
   * replaced on every call and revoked with {@link revokePushToken}.
   */
  async pushToken(project: Project, repo: Repo): Promise<RepoPushToken> {
    if (!repo.provider_access || repo.credential || repo.role === 'reference') {
      throw new HttpError(409, 'conflict', `${repo.name} is not a repo the git provider hosts for this project`);
    }
    let url: URL;
    try {
      url = new URL(repo.remote);
    } catch {
      throw new HttpError(409, 'conflict', `${repo.name} has no HTTP remote`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new HttpError(409, 'conflict', `${repo.name} has no HTTP remote`);
    }
    const name = url.pathname
      .split('/')
      .pop()!
      .replace(/\.git$/, '');
    try {
      // The machine account's repo access is shared by every token of the project (Gitea drops the repos a call does
      // not list): grant what runs get — every provider-hosted repo of the project on this origin (task 508).
      const access = new Map<string, 'read' | 'write'>([[name, 'write']]);
      for (const r of this.repos.list(project.id)) {
        if (r.credential || !r.provider_access || (r.host ?? null) !== (repo.host ?? null)) continue;
        const u = parseHttpUrl(r.remote);
        if (!u || u.origin !== url.origin) continue;
        const n = u.pathname
          .split('/')
          .pop()!
          .replace(/\.git$/, '');
        if (!access.has(n)) access.set(n, r.readonly || r.role === 'reference' ? 'read' : 'write');
      }
      const t = await this.gitOf(repo).issueScopedToken({
        principal: project.slug,
        repos: [...access].map(([n, a]) => ({ name: n, access: a })),
        tokenName: PUSH_TOKEN_NAME,
        scope: 'write',
      });
      return {
        remote: repo.remote,
        username: t.username,
        token: t.token,
        branch: repo.merge_to,
        ...(this.opts.identity ? { identity: this.opts.identity(project.id) } : {}),
        push_branch: `vibem/import-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}`,
      };
    } catch (err) {
      throw providerHttpError(err);
    }
  }

  /** Revokes the owner push token; with `merge`, first merges that pushed branch into `merge_to` and deletes it. */
  async revokePushToken(project: Project, repo: Repo, merge?: string): Promise<RepoPushTokenDelete> {
    const git = this.gitOf(repo);
    try {
      let result: RepoPushTokenDelete['merge'] = null;
      if (merge) {
        if (!git.mergeBranch) {
          throw new HttpError(409, 'conflict', `the git provider ${git.name} cannot merge branches`);
        }
        const name = new URL(repo.remote).pathname
          .split('/')
          .pop()!
          .replace(/\.git$/, '');
        const merged = await git.mergeBranch({
          repo: name,
          head: merge,
          base: repo.merge_to,
          title: `Merge ${merge}`,
          deleteHead: true,
          ...(this.opts.identity ? { identity: this.opts.identity(project.id) } : {}),
        });
        if (merged.status === 'refused') throw new GitProviderError('invalid', merged.message);
        result = merged;
      }
      await git.revokeScopedTokens(project.slug, [PUSH_TOKEN_NAME]);
      return { revoked: true, merge: result };
    } catch (err) {
      throw providerHttpError(err);
    }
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

function parseHttpUrl(remote: string): URL | null {
  try {
    const u = new URL(remote);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

/**
 * Integration `pull_request` and issue sync (SPEC §17.13, task VM-21) need a git provider that opens pull requests
 * and a repo on it (not a generic remote with its own credential); issue sync also one that lists issues (VM-1230:
 * Bitbucket syncs pull requests only). `changed`: only checked when the request sets them; `issueSyncSet`: the request
 * turns issue sync on (a repo that already has it keeps it when other fields change). `tracker`: the project's issues
 * come from an issue tracker (VM-846), so the git provider and the remote do not matter for issue sync (VM-2319).
 */
export function checkIntegration(
  input: {
    integration?: string | undefined;
    issue_sync?: boolean | undefined;
    credential?: unknown;
    remote?: string | undefined;
  },
  git: Pick<GitProvider, 'name' | 'capabilities' | 'listIssues'>,
  opts: { changed?: boolean; issueSyncSet?: boolean; tracker?: boolean | undefined } = {},
): void {
  const { changed = true, issueSyncSet = input.issue_sync === true, tracker = false } = opts;
  if (!changed) return;
  const hostIssues = input.issue_sync === true && !tracker;
  if (issueSyncSet && !tracker && git.capabilities.pullRequests && !git.listIssues) {
    throw new HttpError(
      400,
      'validation_failed',
      `issue_sync needs a git provider whose issues VibeMachine reads (${git.name} has none: only its pull requests are synced)`,
      { field: 'issue_sync' },
    );
  }
  const wants = input.integration === 'pull_request' ? 'integration pull_request' : hostIssues ? 'issue_sync' : null;
  if (!wants) return;
  if (!git.capabilities.pullRequests) {
    throw new HttpError(
      400,
      'validation_failed',
      `${wants} needs a git provider with pull requests (${git.name} has none)`,
      {
        field: input.integration === 'pull_request' ? 'integration' : 'issue_sync',
      },
    );
  }
  if (
    input.credential ||
    (input.remote !== undefined && /^(?:ssh|git\+ssh|ssh\+git):\/\/|^[^/:@\s]+@[^/:\s]+:/i.test(input.remote))
  ) {
    throw new HttpError(
      400,
      'validation_failed',
      `${wants} works with http(s) repos on the git provider, not generic remotes with their own credential or ssh remotes`,
      { field: input.integration === 'pull_request' ? 'integration' : 'issue_sync' },
    );
  }
}
