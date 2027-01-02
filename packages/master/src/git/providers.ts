/**
 * The git hosts of projects and repos (decision 59, task 411). Every host is an integration (VM-3179): the owner's
 * Gitea, Forgejo, GitHub, GitLab and Bitbucket, and those of the master's environment (`VIBEM_GITEA_*`, plugins), whose
 * rows {@link GitProviderService.seed} keeps in step. Beside them stand `builtin`, the master's own git server, and
 * `none` (generic remotes). The global `repo_host` role names the default for new projects; every project records its
 * host at creation and keeps it when the default changes; services resolve it per project ({@link ProjectGit}).
 *
 * The write methods serve the deprecated `/git/providers` routes: thin aliases onto the integrations.
 */
import { clonesFromUrl } from './clone-host.js';
import { maskUrlSecrets } from '../server-environment.js';
import { GIT_PROVIDER_KINDS } from '@vibem/shared';
import type {
  Repo,
  ExtensionRegistry,
  GitProvider,
  GitProviderCreate,
  GitProviderEntry,
  GitProviderPatch,
  Integration,
  IntegrationCreate,
  IntegrationPatch,
  SetupGitChoice,
  UnusedSecrets,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { UNKNOWN_HEALTH } from '../db/repositories/integrations.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { BUILTIN_HOST, gitHostName, NO_HOST } from '../integrations/git-host.js';

/** What services need: the provider of a project, and the one a new project gets. */
export interface ProjectGit {
  forProject(projectId: string): GitProvider;
  /**
   * The provider hosting one repo (VM-3117): its own `host`, else the project's. A host that is gone hosts nothing: the
   * project's credential must never go to another host's remote. Use {@link repoGit}.
   */
  forRepo?(repo: RepoHostRef): GitProvider;
  /** The name of the project's host; `forProject(id).name` is its kind (`github`), shared by accounts. */
  nameFor(projectId: string): string;
  forNewProject(name?: string): { name: string; git: GitProvider };
}

export type RepoHostRef = Pick<Repo, 'project_id' | 'host'>;

/** The provider hosting `repo`; every call for one repo goes through here, project-wide ones through `forProject`. */
export function repoGit(gitFor: Pick<ProjectGit, 'forProject' | 'forRepo'>, repo: RepoHostRef): GitProvider {
  return gitFor.forRepo ? gitFor.forRepo(repo) : gitFor.forProject(repo.project_id);
}

/** A git integration (VM-3178): it hosts projects and repos by its name. */
export interface GitIntegrationHost {
  id: string;
  name: string;
  version: number;
  provider: string;
  url: string | null;
  owner: string | null;
  /** The vault name of its token. */
  secret: string | null;
  enabled: boolean;
  /** Set by the master's environment. */
  env: boolean;
  /** Limited to some projects: a new project cannot start there. */
  limited: boolean;
  created_at: string;
  updated_at: string;
}

export interface GitIntegrationHosts {
  /** Its git provider; undefined when there is none of that name or it is disabled. */
  git(name: string): GitProvider | undefined;
  /** By exact name, disabled ones too. */
  get(name: string): GitIntegrationHost | undefined;
  list(): GitIntegrationHost[];
  /** What a project calls the git integration `ref` names (name, id or an old name). */
  resolve(ref: string): string | undefined;
  /** The default host of new projects as the global `repo_host` role has it; undefined = unset, or it names no host. */
  default(): string | undefined;
  setDefault(name: string): void;
  create(body: IntegrationCreate, actor: string): Integration;
  patch(ref: string, body: IntegrationPatch, ifMatch: number[] | undefined, actor: string): Integration;
  delete(
    ref: string,
    actor: string,
    opts: { deleteSecret?: boolean; ifMatch?: number[] | undefined },
  ): UnusedSecrets & { ok: true };
}

export interface GitProviderServiceDeps {
  repos: Pick<Repositories, 'integrations' | 'projects'>;
  registry: ExtensionRegistry;
  env: { gitProvider: string; giteaUrl: string | undefined; giteaOwner: string | undefined; giteaTokenSecret: string };
  integrations: GitIntegrationHosts;
  events?: EventBus;
  /** Builds a Gitea instance with a token in hand (not in the vault yet): the setup wizard's test (task VM-44). */
  probeGitea?: (cfg: { url: string; owner: string | null; token: string }) => GitProvider;
  /** Whether a pasted token can be stored (the setup wizard's Gitea needs it). */
  canStoreToken?: boolean;
}

/** What the first-run setup wizard can choose (task VM-44). */
export type SetupGitKind = SetupGitChoice['kind'];

/**
 * Whether a provider kind reports pushes and repo events itself: the built-in server through its hooks, Gitea, GitHub
 * and GitLab through webhooks (tasks VM-14, VM-781), Forgejo and Bitbucket too; generic remotes are polled.
 */
export const pushEvents = (kind: string): boolean =>
  ['builtin', 'gitea', 'forgejo', 'github', 'gitlab', 'bitbucket'].includes(kind);

/** `gitea-<host>` for a provider added by the setup wizard (a valid provider name, at most 40 characters). */
export function setupProviderName(url: string): string {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    // fall back to the bare name
  }
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 33)
    .replace(/-+$/, '');
  return slug ? `gitea-${slug}` : 'gitea-main';
}

/**
 * A provider's URL as answers, events and texts show it (VM-3027): `VIBEM_GITEA_URL` may hold a password or a token.
 */
const shownUrl = (url: string | null | undefined): string | null => (url ? maskUrlSecrets(url) : null);

export class GitProviderService implements ProjectGit {
  /** Newest reachability check per provider (task 461), in memory. */
  private readonly checks = new Map<string, { version: number; check: NonNullable<GitProviderEntry['last_check']> }>();

  constructor(private readonly deps: GitProviderServiceDeps) {}

  private get hosts(): GitIntegrationHosts {
    return this.deps.integrations;
  }

  /**
   * At start: the rows of the hosts the environment makes follow it, and projects from before hosts were recorded are
   * pinned to the host of then.
   */
  seed(): void {
    const { env, registry } = this.deps;
    for (const provider of registry.names('git')) {
      if (provider === NO_HOST || provider === BUILTIN_HOST) continue;
      // Plugins registered under their own name too, so VIBEM_GIT_PROVIDER can pick them.
      this.seedEnvHost(
        provider,
        provider === 'gitea'
          ? { url: env.giteaUrl ?? null, owner: env.giteaOwner ?? null, secret: env.giteaTokenSecret }
          : { url: null, owner: null, secret: null },
      );
    }
    // The env Gitea lost its URL (VM-1453: an install that ran the removed bundled Gitea profile, or VIBEM_GITEA_URL
    // dropped): it becomes an added one with the same address, owner and token, so its projects keep working.
    const orphan = registry.has('git', 'gitea') ? undefined : this.envRow('gitea');
    if (orphan?.url) this.rows.update(orphan.id, { source: 'owner' });
    this.deps.repos.projects.pinUnassignedGitProvider(this.defaultName());
  }

  private get rows() {
    return this.deps.repos.integrations;
  }

  private envRow(provider: string) {
    return this.rows.list().find((r) => r.source === 'env' && r.provider === provider && r.kinds.includes('git'));
  }

  private seedEnvHost(provider: string, from: { url: string | null; owner: string | null; secret: string | null }) {
    // VIBEM_GITEA_URL set again: the environment owns the row of that name once more.
    const named = this.rows.byName(provider);
    const row =
      this.envRow(provider) ??
      (named && named.provider === provider && !named.migrated_table && gitHostName(named) ? named : undefined);
    const method = from.secret ? ('token' as const) : ('none' as const);
    if (!row) {
      let name = provider;
      for (let i = 2; this.rows.byName(name); i++) name = `${provider}-${i}`;
      this.rows.create({
        name,
        provider,
        kinds: ['git'],
        url: from.url,
        auth: { method, secret: from.secret, username: null, extra: {} },
        settings: from.owner ? { owner: from.owner } : {},
        capabilities: [],
        allowed_projects: [],
        enabled: true,
        mcp: { enabled: false },
        health: UNKNOWN_HEALTH,
        source: 'env',
        migrated_table: null,
        migrated_key: null,
      });
      return;
    }
    const owner = typeof row.settings.owner === 'string' ? row.settings.owner : null;
    if (row.source === 'env' && row.url === from.url && owner === from.owner && row.auth.secret === from.secret) return;
    const settings = { ...row.settings };
    delete settings.owner;
    if (from.owner) settings.owner = from.owner;
    // What the environment does not say (a registry login, extra secrets, other settings) stays.
    const auth = { ...row.auth, method, secret: from.secret };
    this.rows.update(row.id, { source: 'env', url: from.url, auth, settings, enabled: true });
  }

  /** The default of a fresh install (`VIBEM_GIT_PROVIDER`), also what a cleared `repo_host` role means (VM-3100). */
  initialName(): string {
    const name = this.deps.env.gitProvider;
    if (name === NO_HOST || !this.deps.registry.has('git', name)) return NO_HOST;
    return name === BUILTIN_HOST ? name : (this.envRow(name)?.name ?? NO_HOST);
  }

  /**
   * Stores the default where the global `repo_host` role has none (a first start, a cleared role, a config from before
   * it) or names no git host (VM-3101), so the role always says where new projects go. `none` stays unstored when it is
   * what the environment asks for.
   */
  storeDefault(): void {
    const initial = this.initialName();
    if (this.hosts.default() === undefined && initial !== NO_HOST) this.hosts.setDefault(initial);
  }

  /** The provider of a host by its name; unknown, disabled or unavailable ones → undefined. */
  get(name: string): GitProvider | undefined {
    if (name === NO_HOST || name === BUILTIN_HOST) return this.deps.registry.get('git', name);
    return this.build(name).git;
  }

  /** `error`: why a host cannot be built (a Bitbucket without its workspace). */
  private build(name: string): { git?: GitProvider | undefined; error?: string } {
    try {
      return { git: this.hosts.git(name) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private known(name: string): boolean {
    return name === NO_HOST || name === BUILTIN_HOST ? !!this.get(name) : !!this.hosts.get(name);
  }

  defaultName(): string {
    return this.hosts.default() ?? this.initialName();
  }

  default(): GitProvider {
    return this.get(this.defaultName()) ?? this.deps.registry.require('git', NO_HOST);
  }

  forProject(projectId: string): GitProvider {
    // A host that is off hosts nothing: the default's credential must not go to its repos (VM-1364).
    return this.get(this.nameFor(projectId)) ?? this.deps.registry.require('git', NO_HOST);
  }

  forRepo(repo: RepoHostRef): GitProvider {
    if (!repo.host) return this.forProject(repo.project_id);
    return this.hostNamed(repo.host) ?? this.deps.registry.require('git', NO_HOST);
  }

  /** The provider a `repos.host` value names; undefined when it is gone or unusable. */
  hostNamed(name: string): GitProvider | undefined {
    return this.get(name);
  }

  nameFor(projectId: string): string {
    const name = this.deps.repos.projects.get(projectId)?.git_provider;
    return name && this.known(name) ? name : this.defaultName();
  }

  /** Why a git integration that exists here cannot host a new project; undefined when it can, or is not here. */
  closedToNewProjects(name: string): string | undefined {
    const i = this.hosts.get(name);
    if (!i || (i.enabled && !i.limited)) return undefined;
    return i.enabled ? 'is limited to some projects' : 'is disabled';
  }

  forNewProject(name?: string): { name: string; git: GitProvider } {
    const chosen = this.resolve(name ?? this.defaultName());
    const why = this.closedToNewProjects(chosen);
    if (why) throw HttpError.badRequest(`the git integration ${chosen} ${why}`, { field: 'git_provider' });
    const git = this.get(chosen);
    if (!git) {
      throw HttpError.badRequest(
        `unknown git integration ${chosen} (GET /integrations?kind=git, vibem integration ls --kind git)`,
        { field: 'git_provider' },
      );
    }
    return { name: chosen, git };
  }

  private capabilities(git: GitProvider | undefined, kind: string): GitProviderEntry['capabilities'] {
    const caps = git?.capabilities;
    return {
      repos: caps?.repos ?? false,
      scoped_tokens: caps?.scopedTokens ?? false,
      pull_requests: caps?.pullRequests ?? false,
      branch_protection: caps?.branchProtection ?? false,
      merge: caps?.merge ?? false,
      push_events: pushEvents(kind),
    };
  }

  private entry(i: GitIntegrationHost, usage: Map<string, number>): GitProviderEntry {
    const { git, error } = this.build(i.name);
    return {
      name: i.name,
      version: i.version,
      kind: (GIT_PROVIDER_KINDS as readonly string[]).includes(i.provider)
        ? (i.provider as GitProviderEntry['kind'])
        : 'plugin',
      url: shownUrl(i.url ?? git?.url),
      owner: i.owner,
      token_secret: i.secret,
      is_default: this.defaultName() === i.name,
      env: i.env,
      integration: i.id,
      projects: usage.get(i.name) ?? 0,
      capabilities: this.capabilities(git, i.provider),
      error: !i.enabled
        ? 'the integration is disabled'
        : git
          ? null
          : (error ?? `the integration ${i.name} cannot be used`),
      last_check: this.lastCheck(i.name),
      created_at: i.created_at,
      updated_at: i.updated_at,
    };
  }

  /** `builtin` and `none`: no integration of the owner's, so there is nothing to change on them. */
  private fixedEntry(name: typeof NO_HOST | typeof BUILTIN_HOST, usage: Map<string, number>): GitProviderEntry {
    const git = this.get(name);
    const at = new Date(0).toISOString();
    return {
      name,
      version: 1,
      kind: name,
      url: shownUrl(git?.url),
      owner: null,
      token_secret: null,
      is_default: this.defaultName() === name,
      env: true,
      projects: usage.get(name) ?? 0,
      capabilities: this.capabilities(git, name),
      error: null,
      last_check: this.lastCheck(name),
      created_at: at,
      updated_at: at,
    };
  }

  list(): GitProviderEntry[] {
    const usage = this.deps.repos.projects.gitProviderUsage();
    return [
      ...([BUILTIN_HOST, NO_HOST] as const).filter((n) => this.get(n)).map((n) => this.fixedEntry(n, usage)),
      ...this.hosts.list().map((i) => this.entry(i, usage)),
    ];
  }

  private entryOf(name: string): GitProviderEntry {
    const usage = this.deps.repos.projects.gitProviderUsage();
    if (name === NO_HOST || name === BUILTIN_HOST) {
      if (this.get(name)) return this.fixedEntry(name, usage);
    } else {
      const host = this.hosts.get(name);
      if (host) return this.entry(host, usage);
    }
    throw HttpError.notFound(`git host ${name} not found (vibem integration ls --kind git)`);
  }

  /** The host `ref` names: its name, its integration's id or a former name; unknown ones stay as given. */
  resolve(ref: string): string {
    return this.known(ref) ? ref : (this.hosts.resolve(ref) ?? ref);
  }

  /** `POST /git/providers`. */
  create(body: GitProviderCreate, actor: string): GitProviderEntry {
    const made = this.hosts.create(
      {
        name: body.name,
        provider: body.kind ?? 'gitea',
        kinds: ['git'],
        url: body.url,
        auth: { method: 'token', secret: body.token_secret },
        ...(body.owner ? { settings: { owner: body.owner } } : {}),
      },
      actor,
    );
    return this.entryOf(made.name);
  }

  /** The integration behind an entry; `builtin` and `none` have none to change. */
  private changeable(ref: string): string {
    const entry = this.entryOf(this.resolve(ref));
    if (!entry.integration) throw HttpError.conflict(`${entry.name} is built in and cannot be changed or removed`);
    return entry.integration;
  }

  /** `PATCH /git/providers/:name`. */
  /** 409 for a new URL here while the repos' clone URLs are built on it: the integration moves their remotes too. */
  refuseCloneUrlChange(ref: string, body: GitProviderPatch): void {
    const row = this.rows.byName(this.resolve(ref));
    if (!row || body.url === undefined || body.url === shownUrl(row.url)) return;
    if (!clonesFromUrl(row)) return;
    throw HttpError.conflict(
      `the clone URLs of its repos use the URL of ${row.name}: change it on the integration (PATCH /integrations/${row.name}), the repos follow`,
      { reason: 'integration', field: 'url' },
    );
  }

  patch(ref: string, body: GitProviderPatch, ifMatch: number[] | undefined, actor: string): GitProviderEntry {
    const id = this.changeable(ref);
    const row = this.rows.get(id)!;
    const settings = { ...row.settings };
    if (body.owner !== undefined) {
      delete settings.owner;
      if (body.owner) settings.owner = body.owner;
    }
    const next = this.hosts.patch(
      id,
      {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.url !== undefined ? { url: body.url } : {}),
        ...(body.owner !== undefined ? { settings } : {}),
        ...(body.token_secret !== undefined
          ? { auth: { method: row.auth.method === 'none' ? 'token' : row.auth.method, secret: body.token_secret } }
          : {}),
      },
      ifMatch,
      actor,
    );
    return this.entryOf(next.name);
  }

  /** `DELETE /git/providers/:name`. */
  delete(
    ref: string,
    actor: string,
    opts: { deleteSecret?: boolean; ifMatch?: number[] | undefined } = {},
  ): UnusedSecrets & { ok: true } {
    return this.hosts.delete(this.changeable(ref), actor, opts);
  }

  setDefault(ref: string, actor: string): GitProviderEntry {
    const name = this.resolve(ref);
    const entry = this.entryOf(name);
    this.forNewProject(name);
    this.hosts.setDefault(name);
    this.deps.events?.publish({
      type: 'git_provider.default',
      actor,
      summary: `${name} is the git host of new projects`,
      data: { name, kind: entry.kind, url: entry.url, version: entry.version },
    });
    return { ...entry, is_default: true };
  }

  /** The choices the setup wizard offers on this master (task VM-44): built-ins it has, Gitea when it can add one. */
  setupChoices(): SetupGitKind[] {
    const out: SetupGitKind[] = [];
    if (this.get('builtin')) out.push('builtin');
    if (this.deps.canStoreToken && this.deps.probeGitea) out.push('gitea');
    if (this.get('none')) out.push('none');
    return out;
  }

  /** 400 when the wizard's choice is not available on this master. */
  validateSetup(choice: SetupGitChoice): void {
    if (!this.setupChoices().includes(choice.kind)) {
      throw new HttpError(400, 'validation_failed', `git provider ${choice.kind} is not available on this master`, [
        { path: 'body.git.kind', message: `available: ${this.setupChoices().join(', ') || 'none'}` },
      ]);
    }
  }

  /** Checks the wizard's choice before setup; a Gitea instance with the pasted token, which is not stored. */
  async probeSetup(choice: SetupGitChoice) {
    const git =
      choice.kind === 'gitea'
        ? this.deps.probeGitea!({
            url: choice.url.replace(/\/+$/, ''),
            owner: choice.owner ?? null,
            token: choice.token,
          })
        : this.get(choice.kind)!;
    const status = await git.check();
    const caps = git.capabilities;
    return {
      kind: choice.kind,
      ok: status.ok,
      url: shownUrl(status.url),
      owner: status.owner ?? null,
      version: status.version ?? null,
      error: status.error ?? null,
      capabilities: {
        repos: caps.repos,
        scoped_tokens: caps.scopedTokens,
        pull_requests: caps.pullRequests,
        branch_protection: caps.branchProtection ?? false,
        merge: caps.merge ?? false,
        push_events: pushEvents(choice.kind),
      },
    };
  }

  /**
   * Applies the wizard's choice after setup: a built-in becomes the default; a Gitea instance is added with its token
   * as an auto-created vault secret (`GITEA_TOKEN_<host>`) and becomes the default. Returns the default's name.
   */
  applySetup(choice: SetupGitChoice, actor: string): string {
    this.validateSetup(choice);
    if (choice.kind !== 'gitea') return this.setDefault(choice.kind, actor).name;
    let name = choice.name ?? setupProviderName(choice.url);
    for (let i = 2; this.rows.byName(name) || name === 'gitea'; i++) {
      name = `${(choice.name ?? setupProviderName(choice.url)).slice(0, 36)}-${i}`;
    }
    this.create(
      {
        name,
        kind: 'gitea',
        url: choice.url,
        ...(choice.owner ? { owner: choice.owner } : {}),
        token_secret: { value: choice.token },
      },
      actor,
    );
    this.setDefault(name, actor);
    // Fill its list row's reachability right away (task 461); failures show there.
    void this.check(name).catch(() => undefined);
    return name;
  }

  /** The kind of the default provider as lists show it: a Forgejo is no `gitea` (VM-3178). */
  defaultKind(): string {
    return this.hosts.get(this.defaultName())?.provider ?? this.default().name;
  }

  /** Records a reachability check of a provider, shown in its list row (`last_check`). */
  noteCheck(name: string, status: { ok: boolean; error?: string | null; version?: string | null }): void {
    this.checks.set(name, {
      version: this.hosts.get(name)?.version ?? 0,
      check: {
        ok: status.ok,
        error: status.error ?? null,
        version: status.version ?? null,
        at: new Date().toISOString(),
      },
    });
  }

  /** The newest check of the host as it is now: an older one says nothing about changed settings. */
  private lastCheck(name: string): GitProviderEntry['last_check'] {
    const last = this.checks.get(name);
    return last && last.version === (this.hosts.get(name)?.version ?? 0) ? last.check : null;
  }

  /** The provider's status now (`GitProviderInfo` without the poll interval, which the route adds). */
  async check(ref: string) {
    const name = this.resolve(ref);
    const entry = this.entryOf(name);
    const git = this.get(name);
    if (!git) throw HttpError.conflict(`git host ${name} is not available: ${entry.error ?? 'unknown'}`);
    const status = await git.check();
    this.noteCheck(name, status);
    return {
      kind: entry.kind,
      ok: status.ok,
      url: shownUrl(status.url) ?? entry.url,
      owner: status.owner ?? entry.owner,
      version: status.version ?? null,
      error: status.error ?? null,
      capabilities: entry.capabilities,
      ...(status.mode ? { mode: status.mode } : {}),
      ...(status.mode || status.degraded?.length ? { degraded: status.degraded ?? [] } : {}),
      ...(status.permissions ? { permissions: status.permissions } : {}),
      ...(status.app_events ? { app_events: status.app_events } : {}),
      ...(status.permissions_note ? { permissions_note: status.permissions_note } : {}),
    };
  }
}

/** A single fixed provider (tests and embedders that pass their own `git` to `buildApp`). */
export function fixedProjectGit(git: GitProvider): ProjectGit {
  return { forProject: () => git, nameFor: () => git.name, forNewProject: () => ({ name: git.name, git }) };
}
