import type {
  GitIdentity,
  Project,
  ProjectAction,
  ProjectCreate,
  ProjectGitProviderMoveRepo,
  ProjectGitProviderMoveResult,
  ProjectPatch,
  ProjectStatus,
  ProjectRepoCreate,
} from '@vibem/shared';
import { projectCreatorOf } from '@vibem/shared';
import type { ResolvedRepoInput } from './repo-secrets.js';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { isDeployKeySecret, looksLikePrivateKey, sshPrivateKeyProblem, sshRemote } from '../git/ssh.js';
import type { EventBus } from '../events/bus.js';
import {
  createProjectRemote,
  GitProviderError,
  protectRepoBranches,
  normalizeRemote,
  isSshRemote,
  providerRepoName,
  providerRepoNameSsh,
  RESERVED_REPO_SUFFIX,
  type GitProvider,
  type RemoteRepo,
} from '../git/index.js';
import type { ProjectGit } from '../git/providers.js';
import { parseProviderRef, resolveProviderRef } from '../git/provider-ref.js';
import { slugify, uniqueSlug } from './slug.js';
import { isProjectTemplate, PROJECT_TEMPLATES, templateFiles } from './template.js';
import type { TemplateService } from './template-service.js';

type ProjectTemplateView = ReturnType<TemplateService['resolve']>;

const hasEntities = (b: ProjectTemplateView['bundle']): boolean =>
  Object.keys(b.config).length > 0 ||
  b.automations.length + b.milestones.length + b.skills.length + b.prompts.length > 0;

/** Name of the workspace repo created for every project (SPEC §4.2). */
export const WORKSPACE_REPO = 'workspace';

/** Repo names and workspace paths: simple relative names, no `..`, no absolute paths. */
export const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const REPO_PATH_PATTERN = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Status changes of `POST /projects/:id/<action>`: allowed source statuses → target. */
const TRANSITIONS: Record<ProjectAction, { from: readonly ProjectStatus[]; to: ProjectStatus }> = {
  pause: { from: ['active'], to: 'paused' },
  resume: { from: ['paused', 'archived', 'done'], to: 'active' },
  archive: { from: ['active', 'paused', 'done'], to: 'archived' },
  done: { from: ['active', 'paused'], to: 'done' },
};

export interface ProjectServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & {
    repos: Pick<Repositories, 'projects' | 'repos'> & Partial<Pick<Repositories, 'gitLinks'>>;
  };
  git: GitProvider;
  /** Providers per project (decision 59, task 411); without it every project uses `git`. */
  gitFor?: ProjectGit;
  /** The git integration a project moves to (VM-3178), by name or id; throws when the project may not use it. */
  host?: (ref: string, projectId: string) => Promise<{ name: string; git: GitProvider }>;
  events?: EventBus;
  /** Vault lookup for repo credentials (task 332). */
  secrets?: SecretLookup;
  /** Project templates (SPEC §17.14, task VM-777); without it only the generic workspace files exist. */
  templates?: TemplateService;
  /** The project's commit identity (task VM-1337, config `git.identity`); without it the provider's default. */
  identity?: (projectId: string) => GitIdentity;
}

/** Enough of the vault to check that a repo's credential secret exists. */
export interface SecretLookup {
  get(name: string): unknown;
  /** The value, to check an SSH key credential (VM-833); absent = only existence is checked. */
  reveal?(name: string): string;
}

/**
 * A repo credential (task 332) belongs to an http(s) remote that is not provisioned by the provider, and must name an
 * existing vault secret (`user:password` or a token). On an SSH remote it is the owner's own private key (VM-833),
 * used instead of the project's deploy key (task 323).
 */
export function checkRepoCredential(
  credential: string | null | undefined,
  remote: string | undefined,
  secrets: SecretLookup | undefined,
): void {
  if (!credential) return;
  refuseDeployKey(credential);
  if (!remote) throw new HttpError(400, 'validation_failed', 'a repo credential needs a remote URL');
  if (!/^https?:\/\//i.test(remote) && !sshRemote(remote)) {
    throw new HttpError(400, 'validation_failed', 'credentials apply to http(s) and ssh remotes');
  }
  if (secrets && !secrets.get(credential)) throw HttpError.notFound(`secret ${credential} not found`);
  // An SSH remote's credential is a private key (VM-833); the value is checked where the vault can be read.
  const value = secrets?.reveal?.(credential);
  if (value !== undefined) {
    const problem = sshRemote(remote)
      ? sshPrivateKeyProblem(value)
      : looksLikePrivateKey(value)
        ? 'an SSH private key is the credential of an ssh remote, not of an http(s) one'
        : undefined;
    if (problem) throw new HttpError(400, 'validation_failed', `secret ${credential}: ${problem}`);
  }
}

/**
 * Actors whose repo remotes are trusted with git-provider access (task 414): the owner and internal calls, and a
 * controller under the `allow_all` preset (`trusted`, task VM-290).
 */
export function trustedRepoActor(actor: string, trusted = false): boolean {
  return trusted || actor === 'owner' || actor === 'system';
}

/**
 * Defence in depth for task 414: a controller may not add a repo whose remote the project's git provider hosts (it
 * may be another project's repo) or a provider ref (`gitea:owner/repo`); the owner adds those. Run grants and provider
 * merges skip controller-added repos anyway (`provider_access`).
 */
export async function refuseProviderRemote(
  remote: string | undefined,
  actor: string,
  git: Pick<GitProvider, 'capabilities' | 'getRepo'>,
  trusted = false,
): Promise<void> {
  if (!remote || trustedRepoActor(actor, trusted)) return;
  const forbidden = () =>
    new HttpError(
      403,
      'forbidden',
      'only the owner adds a repo hosted on the git provider (it may belong to another project)',
    );
  if (parseProviderRef(remote)) throw forbidden();
  if (!git.capabilities.repos) return;
  if (isSshRemote(remote)) {
    // SSH spellings of a provider repo (task 455): `ssh://git@host:port/owner/name.git`, `git@host:owner/name.git`.
    let hosted: string | null;
    try {
      hosted = await providerRepoNameSsh(git, remote, { anyLoopback: true });
    } catch (err) {
      throw providerHttpError(err);
    }
    if (hosted) throw forbidden();
    return;
  }
  if (!/^https?:\/\//i.test(remote)) return;
  if (!normalizeRemote(remote)) throw new HttpError(400, 'validation_failed', 'the remote is not a valid http(s) URL');
  let hosted: string | null;
  try {
    hosted = await providerRepoName(git, remote, { anyLoopback: true });
  } catch (err) {
    throw providerHttpError(err);
  }
  if (hosted) throw forbidden();
}

/** A deploy key is an SSH private key: sending it as an http credential would leak it to the remote (task 344). */
function refuseDeployKey(name: string): void {
  if (isDeployKeySecret(name)) {
    throw new HttpError(400, 'validation_failed', `${name} is a deploy key, not an http credential`);
  }
}

/** Mirror credentials (task 335) must name existing vault secrets. */
export function checkMirrorCredentials(
  mirrors: readonly { name: string; credential?: string | null }[] | undefined,
  secrets: SecretLookup | undefined,
): void {
  for (const m of mirrors ?? []) {
    if (m.credential) refuseDeployKey(m.credential);
    if (m.credential && secrets && !secrets.get(m.credential)) {
      throw HttpError.notFound(`secret ${m.credential} (mirror ${m.name}) not found`);
    }
  }
}

type ResolvedRepoCreate = ResolvedRepoInput<ProjectRepoCreate>;
type ProjectCreateInput = Omit<ProjectCreate, 'repos'> & { repos?: ResolvedRepoCreate[] | undefined };

interface PlannedRepo extends ResolvedRepoCreate {
  name: string;
  role: 'workspace' | 'code' | 'reference';
  /** Created in the git provider (no explicit remote given). */
  provision: boolean;
}

/**
 * Projects (SPEC §4.1): creation by name with slug/key derivation, repo provisioning in the git provider and the
 * workspace template; rename keeps the slug; status actions.
 */
export class ProjectService {
  constructor(private readonly opts: ProjectServiceOptions) {}

  /** The git provider a new project gets: the named one or the default. */
  private newProvider(name?: string): { name: string; git: GitProvider } {
    return this.opts.gitFor?.forNewProject(name) ?? { name: name ?? this.opts.git.name, git: this.opts.git };
  }

  /** The provider of a project created with files (`fill`): 409 when it hosts no repos. The import's dry run asks too. */
  fillProvider(name?: string): { name: string; git: GitProvider } {
    const provider = this.newProvider(name);
    if (!provider.git.capabilities.repos) {
      throw HttpError.conflict(`the git provider ${provider.name} hosts no repos: there is nowhere to put the files`);
    }
    return provider;
  }

  async create(
    input: ProjectCreateInput,
    actor: string,
    opts: {
      internal?: boolean;
      trusted?: boolean;
      /**
       * Per repo name: fills a provisioned repo with history instead of the template seed (project import with git
       * bundles, task VM-774); runs before its branches are protected. A failure undoes the project like any
       * provisioning failure.
       */
      history?: ReadonlyMap<string, (cloneUrl: string, git: GitProvider) => Promise<void>>;
      /**
       * Adds commits to the seeded workspace before its branch is protected (folder import, VM-2833). Needs a provider
       * with repos (409 otherwise); a failure undoes the project like any provisioning failure.
       */
      fill?: (target: { project: Project; remote: string; branch: string }, git: GitProvider) => Promise<void>;
    } = {},
  ): Promise<Project> {
    const templates = this.opts.templates;
    let chosen: ProjectTemplateView | undefined;
    if (templates) chosen = templates.resolve(input.template);
    else if (!isProjectTemplate(input.template ?? 'default')) {
      throw new HttpError(400, 'validation_failed', `unknown template "${(input.template ?? '').slice(0, 64)}"`, {
        templates: PROJECT_TEMPLATES,
      });
    }
    const template = chosen?.name ?? input.template ?? 'default';
    // The template's repos layout applies when the caller lists no repos.
    const planned = planRepos(input.repos ?? chosen?.bundle.repos ?? []);
    const { projects, repos } = this.opts.db.repos;
    for (const r of planned) {
      checkRepoCredential(r.credential, r.remote, this.opts.secrets);
      checkMirrorCredentials(r.mirrors, this.opts.secrets);
    }
    const trusted = trustedRepoActor(actor, opts.trusted);
    // The provider is chosen (and validated) before anything is reserved.
    const provider = opts.fill ? this.fillProvider(input.git_provider) : this.newProvider(input.git_provider);
    for (const r of planned) {
      await refuseProviderRemote(r.remote, actor, provider.git, trusted);
      // Provider refs become the provider's clone URL before anything is saved (task VM-48).
      if (r.remote) r.remote = await resolveProviderRef(r.remote, provider);
    }
    // Owner-given remotes get provider access only where the provider hosts them (task 414, VM-1364).
    const hosted = new Set<string>();
    for (const r of planned) {
      if (trusted && r.remote && (await providerHosts(provider.git, r.remote))) hosted.add(r.name);
    }
    if (input.key_prefix && projects.list().some((p) => p.key_prefix === input.key_prefix)) {
      throw HttpError.conflict(`key prefix ${input.key_prefix} is already used by another project`, {
        field: 'key_prefix',
      });
    }

    // Reserve slug, key prefix and repo rows first (synchronous transaction), then talk to the git provider.
    const project = this.opts.db.transaction(() => {
      const slug = uniqueSlug(slugify(input.name), (s) => projects.getBySlug(s) !== undefined);
      const p = projects.create({
        slug,
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.key_prefix ? { key_prefix: input.key_prefix } : {}),
        git_provider: provider.name,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(opts.internal ? { internal: true } : {}),
        created_by: projectCreatorOf(actor),
      });
      for (const r of planned) {
        const { provision: _provision, ...rest } = r;
        // Hosted owner-given remotes keep provider access; provisioned repos get it below (task 414).
        repos.create({
          ...stripUndefined(rest),
          project_id: p.id,
          provider_access: hosted.has(r.name),
          remote_trusted: trusted,
          name_trusted: trusted,
        });
      }
      return p;
    });

    const git = provider.git;
    const provisioned: string[] = [];
    const unprotected: string[] = [];
    let skipped = false;
    try {
      if (!git.capabilities.repos) {
        skipped = planned.some((r) => r.provision);
      } else {
        for (const r of planned.filter((r) => r.provision)) {
          const remote: RemoteRepo = await createProjectRemote(git, project.slug, r.name, {
            description: `${project.name} — ${r.role} repo (VibeMachine)`,
            defaultBranch: r.default_branch ?? 'main',
          });
          const remoteName = remote.name;
          provisioned.push(remoteName);
          const row = repos.getByName(project.id, r.name);
          if (row) repos.update(row.id, { remote: remote.cloneUrl, provider_access: true, remote_trusted: true });
          const history = opts.history?.get(r.name);
          if (history) await history(remote.cloneUrl, git);
          else if (r.role === 'workspace') {
            await git.seedFiles({
              repo: remoteName,
              branch: r.default_branch ?? 'main',
              ...(this.opts.identity ? { author: this.opts.identity(project.id) } : {}),
              message: `Seed workspace from the ${template} template`,
              files: ((ctx) =>
                chosen && templates ? templates.seedFiles(chosen, ctx) : templateFiles('default', ctx))({
                name: project.name,
                slug: project.slug,
                keyPrefix: project.key_prefix,
                description: project.description,
                repos: planned
                  .filter((x) => x.role !== 'workspace')
                  .map((x) => ({ name: x.name, role: x.role, path: x.path ?? x.name })),
              }),
            });
            await opts.fill?.({ project, remote: remote.cloneUrl, branch: r.default_branch ?? 'main' }, git);
          }
          // After seeding (the seed commit goes to the default branch): only the master may push it from now on.
          // A failure does not undo the project: the master retries on its next start (and logs it there).
          const saved = repos.getByName(project.id, r.name);
          if (saved) await protectRepoBranches(git, saved, remoteName).catch(() => unprotected.push(remoteName));
        }
      }
    } catch (err) {
      for (const name of provisioned.reverse()) await git.deleteRepo(name).catch(() => false);
      projects.delete(project.id);
      throw providerHttpError(err);
    }

    // The project row exists since before provisioning (rolled back on failure); its event commits once the
    // provider work is done (a crash in between leaves the row without an event — DECISIONS task 151).
    this.atomic(() =>
      this.opts.events?.publish({
        type: 'project.created',
        project_id: project.id,
        actor,
        summary: `${project.kind === 'workshop' ? 'workshop' : 'project'} ${project.name} created (${project.slug})${skipped ? '; no git provider, repos not provisioned' : ''}`,
        data: {
          slug: project.slug,
          key_prefix: project.key_prefix,
          repos: planned.map((r) => r.name),
          provisioned,
          template,
          kind: project.kind,
          ...(unprotected.length ? { unprotected } : {}),
        },
      }),
    );
    // The template's entities (skills, prompts, config, milestones, automations) as the owner's.
    if (chosen && templates && hasEntities(chosen.bundle)) {
      templates.apply(projects.get(project.id) ?? project, chosen, actor);
    }
    // The template's sample task (VM-1657, guided first run), when asked for.
    if (input.sample_task && chosen && templates) {
      try {
        templates.applySample(projects.get(project.id) ?? project, chosen, actor);
      } catch {
        // The project stands without it: the checklist then asks for a first task.
      }
    }
    return projects.get(project.id) ?? project;
  }

  /**
   * Moves the master's internal project (the global controller's, task 77) onto `providerName` (task VM-178): a git
   * provider that is down must never take the global controller down, so it lives on the master's built-in git (or
   * none). A provider with repos gets a fresh, seeded workspace repo that replaces the old workspace remote; repos of
   * the old provider are dropped from the project (their remotes stay where they are). Without repos the project has
   * none. No-op when the project is there already.
   */
  async rehomeInternal(project: Project, providerName: string, actor = 'system'): Promise<Project> {
    if (!project.internal) throw HttpError.conflict(`${project.slug} is not the internal project`);
    const { projects, repos } = this.opts.db.repos;
    const { name, git } = this.opts.gitFor?.forNewProject(providerName) ?? { name: providerName, git: this.opts.git };
    const rows = repos.list(project.id);
    const workspace = rows.find((r) => r.role === 'workspace');
    if (project.git_provider === name) return project;
    let remote: string | null = null;
    if (git.capabilities.repos) {
      const branch = workspace?.default_branch ?? 'main';
      const created = await createProjectRemote(git, project.slug, workspace?.name ?? 'workspace', {
        description: `${project.name} — workspace repo (VibeMachine)`,
        defaultBranch: branch,
      });
      await git.seedFiles({
        repo: created.name,
        branch,
        ...(this.opts.identity ? { author: this.opts.identity(project.id) } : {}),
        message: 'Seed workspace from the default template',
        files: templateFiles('default', {
          name: project.name,
          slug: project.slug,
          keyPrefix: project.key_prefix,
          description: project.description,
          repos: [],
        }),
      });
      remote = created.cloneUrl;
      const target = { remote, default_branch: branch, merge_to: workspace?.merge_to ?? branch, readonly: false };
      await protectRepoBranches(git, target, created.name).catch(() => false);
    }
    return this.atomic(() => {
      for (const r of rows) {
        if (r.role === 'workspace' && remote) {
          repos.update(r.id, { remote, provider_access: true, remote_trusted: true, credential: null });
        } else {
          repos.delete(r.id);
        }
      }
      if (remote && !workspace) {
        repos.create({ project_id: project.id, name: 'workspace', role: 'workspace', remote, provider_access: true });
      }
      const updated = projects.update(project.id, { git_provider: name }) ?? project;
      this.opts.events?.publish({
        type: 'project.updated',
        project_id: project.id,
        actor,
        summary: `${project.name} moved to the ${name} git provider${remote ? ` (workspace ${remote})` : ''}`,
        data: { fields: ['git_provider'], from: project.git_provider, to: name },
      });
      return updated;
    });
  }

  /**
   * Switches a project to another git provider (owner, task VM-1355) once its repos were moved there by hand (mirror →
   * push → change remote, decision 59): the new provider must host every repo the old one still hosts (both asked
   * through their APIs), else 409 (`details.reason` `not_hosted`) naming them. Repos the new provider hosts get its
   * access when the owner set their remote (`remote_trusted`, VM-2270); an http(s) repo re-pointed there with a
   * credential of its own loses it, the provider's access replaces it (VM-3178). The others keep none of it, whatever
   * credential they have; the old provider's PR and issue links are
   * dropped (the same numbers name other objects on the new one). Tasks, runs, history and the repos' rows stay.
   * `dryRun` reports without changing anything.
   */
  async moveGitProvider(
    project: Project,
    providerName: string,
    opts: { dryRun?: boolean; actor?: string } = {},
  ): Promise<ProjectGitProviderMoveResult> {
    if (project.internal) {
      throw HttpError.conflict(`${project.slug} is the internal project: it follows the master's provider`);
    }
    if (!this.opts.gitFor) throw HttpError.badRequest('this master has one git provider', { field: 'provider' });
    const { name, git } = await this.moveTarget(project, providerName);
    // Onto its own provider (VM-1544): connects the repos it hosts, e.g. after an import that named a provider this
    // master did not have yet; 409 when nothing would change.
    const same = project.git_provider === name;
    const { projects, repos, gitLinks } = this.opts.db.repos;
    const old = this.opts.gitFor.forProject(project.id);
    const hosts = (g: GitProvider, remote: string) =>
      isSshRemote(remote) ? providerRepoNameSsh(g, remote) : providerRepoName(g, remote);
    // Repos on another host stay there; one on the new provider becomes the project's own again (VM-3117).
    const all = repos.list(project.id);
    const rows = all.filter((r) => !r.host || r.host === name);
    const staying = new Set(all.filter((r) => !rows.includes(r)).map((r) => r.id));
    const report: ProjectGitProviderMoveRepo[] = [];
    const blocking: string[] = [];
    for (const r of rows) {
      let hosted = false;
      // A deploy key keeps working over ssh: only an http(s) credential gives way to the provider's access.
      if (r.remote && (!r.credential || !isSshRemote(r.remote))) {
        try {
          hosted = (await hosts(git, r.remote)) !== null;
        } catch (err) {
          throw new HttpError(502, 'unavailable', `${name} could not be asked about ${r.name}: ${String(err)}`);
        }
      }
      // Only a repo the old provider still hosts blocks: moving would cut its access. A remote it does not host (an
      // external one bound with its access) just loses a credential it should not get; an old provider that cannot
      // answer blocks (its repos may be there).
      if (r.provider_access && !hosted && !r.host) {
        const onOld = await hosts(old, r.remote).then(
          (n) => n !== null,
          () => true,
        );
        if (onOld) blocking.push(r.name);
      }
      report.push({
        name: r.name,
        remote: r.remote,
        hosted,
        provider_access_before: r.provider_access,
        provider_access: hosted && r.remote_trusted === true,
        remote_trusted: r.remote_trusted === true,
        ...(hosted && r.remote_trusted === true && r.credential ? { credential_removed: r.credential } : {}),
      });
    }
    // The dry run still reports: the web UI offers to connect a repo from it (VM-3021).
    if (!opts.dryRun && same && report.every((r) => r.provider_access === r.provider_access_before)) {
      const unset = report.filter((r) => r.hosted && !r.provider_access).map((r) => r.name);
      throw HttpError.conflict(
        `${project.slug} is on the ${name} git provider already` +
          (unset.length ? `; to connect ${unset.join(', ')}, set the same remote again as the owner` : ''),
      );
    }
    // The same provider's links name the same objects: they stay.
    const oldLinks = same
      ? []
      : (gitLinks?.list({ project_id: project.id }) ?? []).filter((l) => !staying.has(l.repo_id));
    const links = oldLinks.length;
    const result = (p: Project, dryRun: boolean): ProjectGitProviderMoveResult => ({
      dry_run: dryRun,
      from: project.git_provider ?? '',
      to: name,
      repos: report,
      blocking,
      links_removed: links,
      project: p,
    });
    if (opts.dryRun) return result(project, true);
    if (blocking.length) {
      throw new HttpError(
        409,
        'conflict',
        `${name} does not host ${blocking.join(', ')}: push them there and point their remotes at it first`,
        { reason: 'not_hosted', repos: blocking },
      );
    }
    const updated = this.atomic(() => {
      for (const r of report) {
        const row = rows.find((x) => x.name === r.name)!;
        if (row.provider_access !== r.provider_access || row.host || r.credential_removed) {
          repos.update(row.id, {
            provider_access: r.provider_access,
            host: null,
            ...(r.credential_removed ? { credential: null } : {}),
          });
        }
      }
      gitLinks?.remove(oldLinks.map((l) => l.id));
      const moved = projects.update(project.id, { git_provider: name }) ?? project;
      this.opts.events?.publish({
        type: 'project.updated',
        project_id: project.id,
        actor: opts.actor ?? 'system',
        summary: same
          ? `${project.name}'s repos connected to its ${name} git provider`
          : `${project.name} moved from the ${project.git_provider ?? 'default'} git provider to ${name}`,
        data: {
          fields: ['git_provider'],
          from: project.git_provider,
          to: name,
          repos: report.map((r) => ({ name: r.name, remote: r.remote, provider_access: r.provider_access })),
          links_removed: links,
        },
      });
      return moved;
    });
    // The new provider's protection for its repos (task 287), in the background like a changed remote.
    for (const row of repos.list(project.id).filter((r) => r.provider_access && !r.host)) {
      void protectRepoBranches(git, row).catch(() => false);
    }
    return result(updated, false);
  }

  /**
   * Where a project moves (VM-3178): an enabled git integration it may use, by name or id. Anything that is no
   * integration for it is looked up like a new project's provider (`none`, a plugin's).
   */
  private async moveTarget(project: Project, ref: string): Promise<{ name: string; git: GitProvider }> {
    try {
      if (this.opts.host && ref !== 'none') return await this.opts.host(ref, project.id);
    } catch (err) {
      if (!(err instanceof HttpError) || err.statusCode !== 404) throw err;
    }
    return this.opts.gitFor!.forNewProject(ref);
  }

  /** A state change and its events in one transaction; events reach listeners after the commit (SPEC §17.3). */
  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  update(project: Project, patch: ProjectPatch, actor: string): Project {
    return this.atomic(() => this.doUpdate(project, patch, actor));
  }

  private doUpdate(project: Project, patch: ProjectPatch, actor: string): Project {
    const changed = Object.keys(patch).filter(
      (k) =>
        patch[k as keyof ProjectPatch] !== undefined && patch[k as keyof ProjectPatch] !== project[k as keyof Project],
    );
    const updated = this.opts.db.repos.projects.update(project.id, patch) ?? project;
    if (changed.length > 0) {
      const renamed = changed.includes('name');
      this.opts.events?.publish({
        type: 'project.updated',
        project_id: project.id,
        actor,
        summary: renamed
          ? `project ${project.name} renamed to ${updated.name}`
          : `project ${updated.name} updated (${changed.join(', ')})`,
        data: { fields: changed, ...(renamed ? { from: project.name, to: updated.name } : {}) },
      });
    }
    return updated;
  }

  /** Applies a status action; the same status again is a no-op, other invalid moves are 409. */
  /**
   * `POST /projects/:id/promote` (SPEC §17.34, task 328): a workshop becomes a product — the scheduler starts runs for
   * it from now on (backlog and repos are added the usual way). Already a product → 409.
   */
  promote(project: Project, actor: string): Project {
    return this.atomic(() => {
      if (project.kind !== 'workshop') {
        throw new HttpError(409, 'invalid_transition', 'only a workshop can be promoted to a product', {
          kind: project.kind,
        });
      }
      // A product is never put to sleep: a dormant workshop wakes when promoted (task 445).
      const updated =
        this.opts.db.repos.projects.update(project.id, { kind: 'product', dormant_since: null }) ?? project;
      this.opts.events?.publish({
        type: 'project.promoted',
        project_id: project.id,
        actor,
        summary: `project ${project.name}: workshop → product`,
        data: {
          from: 'workshop',
          to: 'product',
          ...(project.dormant_since ? { dormant_since: project.dormant_since } : {}),
        },
      });
      return updated;
    });
  }

  /**
   * Resuming a project cancels its pause after cycle (the drain, VM-945), also one left from before a pause (VM-3195):
   * a resumed project takes tasks. Whether there was one. Set by the app once pause points exist.
   */
  onResume: ((project: Project, actor: string) => boolean) | undefined;

  act(project: Project, action: ProjectAction, actor: string): Project {
    if (action === 'resume' && project.status === 'active' && this.onResume?.(project, actor)) {
      return (this.opts.db.repos.projects.get(project.id) as Project | undefined) ?? project;
    }
    return this.atomic(() => {
      const updated = this.doAct(project, action, actor);
      if (action === 'resume' && project.status !== 'active') this.onResume?.(updated, actor);
      return updated;
    });
  }

  private doAct(project: Project, action: ProjectAction, actor: string): Project {
    const t = TRANSITIONS[action];
    if (project.status === t.to) return project;
    if (!t.from.includes(project.status)) {
      throw new HttpError(409, 'invalid_transition', `cannot ${action} a project that is ${project.status}`, {
        from: project.status,
        action,
      });
    }
    const updated = this.opts.db.repos.projects.update(project.id, { status: t.to }) ?? project;
    this.opts.events?.publish({
      type: `project.${t.to === 'active' ? 'resumed' : t.to}`,
      project_id: project.id,
      actor,
      summary: `project ${project.name}: ${project.status} → ${t.to}`,
      data: { from: project.status, to: t.to },
    });
    return updated;
  }
}

/** Workspace directories no repo may live in (case-insensitive first segment). */
const RESERVED_TOP = ['.vibemachine'];

/**
 * Why a code/reference repo path is not acceptable inside a workspace, or null when it is (task 130): it must be a
 * plain relative path, no segment may be `.git` (a clone there corrupts the workspace repo or plants git hooks), it
 * may not sit in a reserved directory, and it may neither equal nor contain/sit inside another repo path (nested
 * clones show up as untracked files of the outer one). Comparison is case-insensitive (case-folding filesystems).
 * Shared by project creation and the repos API.
 */
export function repoPathProblem(path: string, others: readonly string[]): string | null {
  if (!REPO_PATH_PATTERN.test(path)) return 'path must be a relative path inside the workspace';
  const segments = path.toLowerCase().split('/');
  if (segments.includes('.git')) return 'path must not contain a .git directory';
  if (RESERVED_TOP.includes(segments[0] ?? '')) return `path ${path} is reserved by VibeMachine`;
  const lower = path.toLowerCase();
  for (const other of others) {
    const o = other.toLowerCase();
    if (o === lower) return `path ${path} is used twice`;
    if (lower.startsWith(`${o}/`) || o.startsWith(`${lower}/`)) {
      return `path ${path} overlaps the repo path ${other} (nested repos are not allowed)`;
    }
  }
  return null;
}

/** Repos of a new project: the given ones plus a workspace repo when none is listed. */
function planRepos(input: ResolvedRepoCreate[]): PlannedRepo[] {
  const out: PlannedRepo[] = [];
  const names = new Set<string>();
  const paths = new Set<string>();
  const list = input.some((r) => r.role === 'workspace')
    ? input
    : [{ name: WORKSPACE_REPO, role: 'workspace' as const }, ...input];
  for (const r of list) {
    const role = r.role ?? 'code';
    const where = `repo "${r.name.slice(0, 64)}"`;
    if (!REPO_NAME_PATTERN.test(r.name)) {
      throw new HttpError(400, 'validation_failed', `${where}: name must be letters, digits, ".", "_" or "-"`);
    }
    if (RESERVED_REPO_SUFFIX.test(r.name)) {
      throw new HttpError(400, 'validation_failed', `${where}: name must not end in .git, .wiki, .rss or .atom`);
    }
    if (names.has(r.name.toLowerCase())) throw new HttpError(400, 'validation_failed', `${where} is listed twice`);
    names.add(r.name.toLowerCase());
    if (role === 'workspace') {
      if (out.some((x) => x.role === 'workspace')) {
        throw new HttpError(400, 'validation_failed', 'a project has exactly one workspace repo');
      }
      if (r.path !== undefined && r.path !== '.') {
        throw new HttpError(400, 'validation_failed', `${where}: the workspace repo is mounted at "."`);
      }
    } else {
      const path = r.path ?? r.name;
      const problem = repoPathProblem(path, [...paths]);
      if (problem) throw new HttpError(400, 'validation_failed', `${where}: ${problem}`);
      paths.add(path);
    }
    if (role === 'reference' && !r.remote) {
      throw new HttpError(400, 'validation_failed', `${where}: a reference repo needs a remote`);
    }
    out.push({ ...r, role, provision: !r.remote && role !== 'reference' });
  }
  return out;
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Git provider failures as API errors: name clash → 409, everything else → 503 (provider not usable). */
export function providerHttpError(err: unknown): unknown {
  if (!(err instanceof GitProviderError)) return err;
  if (err.code === 'exists') {
    return HttpError.conflict(`a repo with this name already exists in the git provider: ${err.message}`);
  }
  return new HttpError(503, 'unavailable', `git provider: ${err.message}`, { provider_error: err.code });
}

/**
 * Does the project's provider host `remote` (VM-1364)? Asked through its API like the provider move (VM-1355): the
 * repo's clone or SSH URL must name the same host and path. A provider without repos hosts nothing; one that cannot
 * answer refuses the change (503) rather than guessing either way.
 */
export async function providerHosts(
  git: Pick<GitProvider, 'capabilities' | 'getRepo'>,
  remote: string,
): Promise<boolean> {
  if (!git.capabilities.repos) return false;
  try {
    const name = isSshRemote(remote) ? await providerRepoNameSsh(git, remote) : await providerRepoName(git, remote);
    return name !== null;
  } catch (err) {
    throw providerHttpError(err);
  }
}
