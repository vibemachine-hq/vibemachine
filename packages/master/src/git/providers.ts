/**
 * Git providers configured at runtime (decision 59, task 411). The extension registry holds the built-ins (`none`,
 * `builtin` with a data dir, the env-configured `gitea`); the `git_providers` table lists them plus Gitea instances
 * the owner adds, and marks one as the default for new projects. Every project records its provider at creation and
 * keeps it when the default changes; services resolve the provider per project ({@link ProjectGit}).
 */
import { maskUrlSecrets } from '../server-environment.js';
import { GIT_PROVIDER_KINDS } from '@vibem/shared';
import type {
  Repo,
  ExtensionRegistry,
  GitProvider,
  GitProviderCreate,
  GitProviderEntry,
  GitProviderPatch,
  SecretInput,
  SetupGitChoice,
  UnusedSecrets,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { GitProviderRow } from '../db/repositories/git-providers.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { secretInputName, type InlineSecrets, type SecretVault } from '../secrets/index.js';

/** What services need: the provider of a project, and the one a new project gets. */
export interface ProjectGit {
  forProject(projectId: string): GitProvider;
  /**
   * The provider hosting one repo (VM-3117): its own `host`, else the project's. A host that is gone hosts nothing: the
   * project's credential must never go to another host's remote. Use {@link repoGit}.
   */
  forRepo?(repo: RepoHostRef): GitProvider;
  /** The name of the project's provider record; `forProject(id).name` is its kind (`github`), shared by accounts. */
  nameFor(projectId: string): string;
  forNewProject(name?: string): { name: string; git: GitProvider };
}

export type RepoHostRef = Pick<Repo, 'project_id' | 'host'>;

/** The provider hosting `repo`; every call for one repo goes through here, project-wide ones through `forProject`. */
export function repoGit(gitFor: Pick<ProjectGit, 'forProject' | 'forRepo'>, repo: RepoHostRef): GitProvider {
  return gitFor.forRepo ? gitFor.forRepo(repo) : gitFor.forProject(repo.project_id);
}

/** A git integration without a `git_providers` record (VM-3178): it hosts projects and repos by its own name. */
export interface GitIntegrationHost {
  id: string;
  name: string;
  version: number;
  provider: string;
  url: string | null;
  owner: string | null;
  enabled: boolean;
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
  /** What a project calls the git integration `ref` names (name, id or an old name), a provider record's included. */
  resolve(ref: string): string | undefined;
  /** The one the global `repo_host` role names: the default host of new projects. */
  default(): string | undefined;
  /** Makes one the default of new projects; null gives the default back to the provider records. */
  setDefault(name: string | null): void;
}

const BUILTIN_KINDS = ['none', 'builtin', 'gitea'] as const;

export interface GitProviderServiceDeps {
  repos: Pick<Repositories, 'gitProviders' | 'projects'> & Partial<Pick<Repositories, 'events'>>;
  registry: ExtensionRegistry;
  env: { gitProvider: string; giteaUrl: string | undefined; giteaOwner: string | undefined; giteaTokenSecret: string };
  vault?: Pick<SecretVault, 'reveal'>;
  /** Resolves `token_secret` inputs (name or pasted value, task VM-65); absent = names only, unchecked. */
  inline?: InlineSecrets;
  events?: EventBus;
  /** Builds an added Gitea instance (from `extensions.ts`: core names no implementation); none = unavailable. */
  createGitea?: (cfg: { url: string; owner: string | null; tokenSecret: string | null; name?: string }) => GitProvider;
  /** Builds an added GitHub or GitLab instance (task VM-16); none = those kinds are unavailable. */
  createHosted?: (cfg: {
    kind: 'github' | 'gitlab';
    url: string;
    owner: string | null;
    tokenSecret: string | null;
    /** The record's name (VM-1159). */
    name?: string;
  }) => GitProvider;
  /** The git integrations without a `git_providers` record (Forgejo, Bitbucket; VM-3117, VM-3178). */
  integrations?: GitIntegrationHosts;
  /** Whether the integration of a provider record puts its own URL into the clone URLs (VM-3182). */
  clonesFromUrl?: (name: string) => boolean;
  /** Builds a Gitea instance with a token in hand (not in the vault yet): the setup wizard's test (task VM-44). */
  probeGitea?: (cfg: { url: string; owner: string | null; token: string }) => GitProvider;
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
  private readonly added = new Map<string, { version: number; git: GitProvider }>();
  /** Newest reachability check per provider (task 461), in memory. */
  private readonly checks = new Map<string, NonNullable<GitProviderEntry['last_check']>>();

  constructor(private readonly deps: GitProviderServiceDeps) {}

  private get repos() {
    return this.deps.repos.gitProviders;
  }

  /**
   * Rows for the registry's built-ins (the env Gitea follows its env vars), the default on a fresh install =
   * `VIBEM_GIT_PROVIDER`, and projects from before (no provider recorded) pinned to the provider of then.
   */
  seed(): void {
    const { env, registry } = this.deps;
    // Plugins registered under their own name are seeded too (kind `plugin`), so VIBEM_GIT_PROVIDER can pick them.
    for (const name of registry.names('git').filter((n) => !(BUILTIN_KINDS as readonly string[]).includes(n))) {
      if (!this.repos.get(name)) this.repos.create({ name, kind: 'plugin', env: true });
    }
    for (const kind of BUILTIN_KINDS) {
      if (!registry.has('git', kind)) {
        // The env Gitea lost its URL (VM-1453: an install that ran the removed bundled Gitea profile, or
        // VIBEM_GITEA_URL dropped): the row becomes an added provider with the same URL, owner and token secret, so
        // its projects keep working against that Gitea as an external one instead of losing their provider.
        const orphan = kind === 'gitea' ? this.repos.get(kind) : undefined;
        if (orphan?.env && orphan.url) this.repos.update(kind, { env: false });
        continue;
      }
      const fromEnv =
        kind === 'gitea'
          ? { url: env.giteaUrl ?? null, owner: env.giteaOwner ?? null, token_secret: env.giteaTokenSecret }
          : {};
      const row = this.repos.get(kind);
      if (!row) this.repos.create({ name: kind, kind, env: true, ...fromEnv });
      else if (
        kind === 'gitea' &&
        (!row.env ||
          row.url !== fromEnv.url ||
          row.owner !== fromEnv.owner ||
          row.token_secret !== fromEnv.token_secret)
      ) {
        // VIBEM_GITEA_URL set (again): the env owns the row.
        this.repos.update(kind, { ...fromEnv, env: true });
      }
    }
    const active = this.initialName();
    if (!this.repos.list().some((r) => r.is_default)) this.repos.setDefault(active);
    this.repos.pinUnassignedProjects(active);
  }

  /** The default of a fresh install (`VIBEM_GIT_PROVIDER`), also what an unset global `repo_host` role means (VM-3100). */
  initialName(): string {
    return this.repos.get(this.deps.env.gitProvider) ? this.deps.env.gitProvider : 'none';
  }

  /** The provider instance of a row or git integration name; unknown or unavailable names → undefined. */
  get(name: string): GitProvider | undefined {
    const row = this.repos.get(name);
    if (!row) return this.integrationGit(name).git;
    if (row.env) return this.deps.registry.get('git', row.name);
    const cached = this.added.get(name);
    if (cached && cached.version === row.version) return cached.git;
    const git = this.instance(row);
    if (git) this.added.set(name, { version: row.version, git });
    return git;
  }

  /** Builds an added provider; a row it cannot build (e.g. stored before URLs were validated) is unavailable. */
  private instance(row: GitProviderRow): GitProvider | undefined {
    try {
      return this.build(row);
    } catch {
      return undefined;
    }
  }

  /** The factory call of an added row by kind (Gitea, GitHub, GitLab); undefined when this master has no factory. */
  private build(row: GitProviderRow): GitProvider | undefined {
    const cfg = { url: row.url ?? '', owner: row.owner, tokenSecret: row.token_secret };
    if (row.kind === 'github' || row.kind === 'gitlab') {
      return this.deps.createHosted?.({ kind: row.kind, ...cfg, name: row.name });
    }
    return this.deps.createGitea?.({ ...cfg, name: row.name });
  }

  /** Why an added row cannot be built (task 415), null when it can (or is built in). */
  private rowError(row: GitProviderRow): string | null {
    if (row.env) return null;
    try {
      this.build(row);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /** The git integration without a record that is the default, if one is (VM-3178). */
  private integrationDefault(): string | undefined {
    const name = this.deps.integrations?.default();
    return name !== undefined && !this.repos.get(name) ? name : undefined;
  }

  defaultName(): string {
    return this.integrationDefault() ?? this.recordDefault();
  }

  private recordDefault(): string {
    return this.repos.list().find((r) => r.is_default)?.name ?? 'none';
  }

  default(): GitProvider {
    return this.get(this.defaultName()) ?? this.deps.registry.require('git', 'none');
  }

  forProject(projectId: string): GitProvider {
    const name = this.nameFor(projectId);
    // A git integration that is off hosts nothing: the default's credential must not go to its repos (VM-1364).
    return this.get(name) ?? (this.integration(name) ? this.deps.registry.require('git', 'none') : this.default());
  }

  forRepo(repo: RepoHostRef): GitProvider {
    if (!repo.host) return this.forProject(repo.project_id);
    return this.hostNamed(repo.host) ?? this.deps.registry.require('git', 'none');
  }

  /** The provider a `repos.host` value names; undefined when it is gone or unusable. */
  hostNamed(name: string): GitProvider | undefined {
    return this.get(name);
  }

  /** A git integration's provider; `error`: why it cannot be built (a Bitbucket without its workspace). */
  private integrationGit(name: string): { git?: GitProvider | undefined; error?: string } {
    try {
      return { git: this.deps.integrations?.git(name) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The git integration a name without a record belongs to. */
  private integration(name: string): GitIntegrationHost | undefined {
    return this.repos.get(name) ? undefined : this.deps.integrations?.get(name);
  }

  nameFor(projectId: string): string {
    const name = this.deps.repos.projects.get(projectId)?.git_provider;
    return name && (this.get(name) || this.integration(name)) ? name : this.defaultName();
  }

  /** Why a git integration that exists here cannot host a new project; undefined when it can, or is not here. */
  closedToNewProjects(name: string): string | undefined {
    const i = this.integration(name);
    if (!i || (i.enabled && !i.limited)) return undefined;
    return i.enabled ? 'is limited to some projects' : 'is disabled';
  }

  forNewProject(name?: string): { name: string; git: GitProvider } {
    const given = name ?? this.defaultName();
    const chosen = this.repos.get(given) ? given : (this.deps.integrations?.resolve(given) ?? given);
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

  /** The list entry of a git integration without a record; it is changed through `/integrations` (VM-3178). */
  private integrationEntry(i: GitIntegrationHost, usage: Map<string, number>): GitProviderEntry {
    const caps = this.get(i.name)?.capabilities;
    return {
      name: i.name,
      version: i.version,
      kind: (GIT_PROVIDER_KINDS as readonly string[]).includes(i.provider)
        ? (i.provider as GitProviderEntry['kind'])
        : 'plugin',
      url: shownUrl(i.url),
      owner: i.owner,
      token_secret: null,
      is_default: this.defaultName() === i.name,
      env: false,
      integration: i.id,
      projects: usage.get(i.name) ?? 0,
      capabilities: {
        repos: caps?.repos ?? false,
        scoped_tokens: caps?.scopedTokens ?? false,
        pull_requests: caps?.pullRequests ?? false,
        branch_protection: caps?.branchProtection ?? false,
        merge: caps?.merge ?? false,
        push_events: pushEvents(i.provider),
      },
      error: i.enabled
        ? caps
          ? null
          : (this.integrationGit(i.name).error ?? `the integration ${i.name} cannot be used`)
        : 'the integration is disabled',
      last_check: this.checks.get(i.name) ?? null,
      created_at: i.created_at,
      updated_at: i.updated_at,
    };
  }

  /** 409 for a write on a git integration without a record: `/integrations` holds it. */
  private refuseIntegration(name: string): void {
    const i = this.integration(name);
    if (!i) return;
    throw HttpError.conflict(`${i.name} is an integration: change it there (PATCH /integrations/${i.name})`, {
      reason: 'integration',
      integration: i.id,
    });
  }

  private entry(row: GitProviderRow, usage: Map<string, number>): GitProviderEntry {
    const git = this.get(row.name);
    const caps = git?.capabilities;
    return {
      name: row.name,
      version: row.version,
      kind: row.kind,
      url: shownUrl(row.url ?? git?.url),
      owner: row.owner,
      token_secret: row.token_secret,
      is_default: row.is_default && !this.integrationDefault(),
      env: row.env,
      projects: usage.get(row.name) ?? 0,
      capabilities: {
        repos: caps?.repos ?? false,
        scoped_tokens: caps?.scopedTokens ?? false,
        pull_requests: caps?.pullRequests ?? false,
        branch_protection: caps?.branchProtection ?? false,
        merge: caps?.merge ?? false,
        push_events: pushEvents(row.kind),
      },
      error: git ? null : this.rowError(row),
      last_check: this.checks.get(row.name) ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  list(): GitProviderEntry[] {
    const usage = this.repos.usage();
    return [
      ...this.repos.list().map((r) => this.entry(r, usage)),
      ...(this.deps.integrations?.list() ?? [])
        .filter((i) => !this.repos.get(i.name))
        .map((i) => this.integrationEntry(i, usage)),
    ];
  }

  private row(name: string): GitProviderRow {
    const row = this.repos.get(name);
    if (!row) throw HttpError.notFound(`git provider ${name} not found`);
    return row;
  }

  /**
   * The current name of a provider addressed by `name` (task VM-46): itself when it exists, else the name it was
   * renamed to (newest `git_provider.renamed` from `name`, followed through later renames); unknown names stay as given.
   */
  resolve(name: string): string {
    let current = name;
    const seen = new Set<string>();
    while (!this.repos.get(current) && !seen.has(current)) {
      seen.add(current);
      const from = current;
      const hit = this.deps.repos.events
        ?.list({ type: 'git_provider.renamed', limit: 200 })
        .find((e) => (e.data as { from?: unknown }).from === from);
      const to = (hit?.data as { name?: unknown } | undefined)?.name;
      if (typeof to !== 'string') return name;
      current = to;
    }
    return this.repos.get(current) ? current : (this.deps.integrations?.resolve(name) ?? name);
  }

  /** Validates a new name like {@link create} does (taken or reserved → 409). */
  private checkFreeName(name: string, url: string): void {
    if (this.repos.get(name)) {
      throw HttpError.conflict(`git provider ${name} already exists`, { reason: 'exists', field: 'name' });
    }
    // Projects name their host by this name: two of one name would send one's credential to the other (VM-3178).
    if (this.integration(name)) {
      throw HttpError.conflict(`a git integration ${name} already exists`, { reason: 'exists', field: 'name' });
    }
    // The built-in names stay reserved even when not listed (e.g. `gitea` without VIBEM_GITEA_URL, task VM-45).
    if ((BUILTIN_KINDS as readonly string[]).includes(name)) {
      const what =
        name === 'gitea' ? 'the Gitea configured by the environment (VIBEM_GITEA_URL)' : 'a built-in provider';
      throw HttpError.conflict(
        `git provider name ${name} is reserved for ${what}; choose another name (e.g. ${setupProviderName(url)})`,
        { reason: 'reserved', field: 'name' },
      );
    }
  }

  create(body: GitProviderCreate, actor: string): GitProviderEntry {
    this.checkFreeName(body.name, body.url);
    const url = body.url.replace(/\/+$/, '');
    // The pasted token's secret and the provider row commit together (a failed insert leaves no stray secret).
    const kind = body.kind ?? 'gitea';
    if ((kind === 'github' || kind === 'gitlab') && !this.deps.createHosted) {
      throw HttpError.badRequest(`${kind} providers are not available on this master`, { field: 'kind' });
    }
    const row = this.atomic(() => {
      const created = this.repos.create({
        name: body.name,
        kind,
        url,
        owner: body.owner ?? null,
        token_secret: this.tokenSecret(body.name, url, body.token_secret, null, actor, kind),
      });
      this.publish(
        'git_provider.created',
        created,
        actor,
        `git provider ${created.name} added (${shownUrl(created.url)})`,
      );
      return created;
    });
    return this.entry(row, this.repos.usage());
  }

  private atomic<T>(fn: () => T): T {
    return this.deps.events ? this.deps.events.atomic(fn) : fn();
  }

  /**
   * `token_secret` input → secret name: a pasted value becomes (or rotates) `GITEA_TOKEN_<host>` (task VM-65),
   * `GITHUB_TOKEN_<host>` or `GITLAB_TOKEN_<host>` (VM-16).
   */
  private tokenSecret(
    name: string,
    url: string,
    input: SecretInput,
    current: string | null,
    actor: string,
    kind: string = 'gitea',
  ): string {
    const inline = this.deps.inline;
    if (!inline) {
      const named = secretInputName(input);
      if (named === undefined) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
      return named;
    }
    let host = name;
    try {
      host = new URL(url).hostname || name;
    } catch {
      // keep the provider name
    }
    const prefix = kind === 'github' ? 'GITHUB' : kind === 'gitlab' ? 'GITLAB' : 'GITEA';
    return inline.resolve(input, {
      kind: 'git_provider',
      id: name,
      suggest: `${prefix}_TOKEN_${host}`,
      current,
      actor,
    });
  }

  /** 409 for a new URL here while the repos' clone URLs are built on it: the integration moves their remotes too. */
  refuseCloneUrlChange(ref: string, body: GitProviderPatch): void {
    const row = this.repos.get(this.resolve(ref));
    if (!row || body.url === undefined || body.url === shownUrl(row.url)) return;
    if (!this.deps.clonesFromUrl?.(row.name)) return;
    throw HttpError.conflict(
      `the clone URLs of its repos use the URL of ${row.name}: change it on the integration (PATCH /integrations/${row.name}), the repos follow`,
      { reason: 'integration', field: 'url' },
    );
  }

  patch(ref: string, body: GitProviderPatch, ifMatch: number[] | undefined, actor: string): GitProviderEntry {
    let name = this.resolve(ref);
    this.refuseIntegration(name);
    const row = this.row(name);
    if (row.env) {
      throw HttpError.conflict(`${name} is configured by the master's environment (VIBEM_GIT_PROVIDER, VIBEM_GITEA_*)`);
    }
    checkVersion(row, ifMatch);
    const rename = body.name !== undefined && body.name !== name ? body.name : undefined;
    if (rename) this.checkFreeName(rename, body.url ?? row.url ?? '');
    // A client that sends every field back sends the masked URL it was shown: unchanged.
    const url = body.url !== undefined && body.url !== shownUrl(row.url) ? body.url.replace(/\/+$/, '') : undefined;
    const updated = this.atomic(() => {
      if (rename) {
        const from = name;
        const renamed = this.repos.rename(from, rename)!;
        this.deps.events?.publish({
          type: 'git_provider.renamed',
          actor,
          summary: `git provider renamed ${from} → ${rename}`,
          data: { name: rename, from, kind: renamed.kind, url: shownUrl(renamed.url), version: renamed.version },
        });
        this.added.delete(from);
        this.checks.delete(from);
        name = rename;
        if (url === undefined && body.owner === undefined && body.token_secret === undefined) return renamed;
      }
      const token =
        body.token_secret !== undefined
          ? this.tokenSecret(name, url ?? row.url ?? '', body.token_secret, row.token_secret, actor, row.kind)
          : undefined;
      const next = this.repos.update(name, {
        ...(url !== undefined ? { url } : {}),
        ...(body.owner !== undefined ? { owner: body.owner } : {}),
        ...(token !== undefined ? { token_secret: token } : {}),
      })!;
      this.publish('git_provider.updated', next, actor, `git provider ${name} changed`);
      return next;
    });
    this.added.delete(name); // rebuilt with the new settings (and a rotated token) on next use
    this.checks.delete(name); // the old check says nothing about the new settings
    return this.entry(updated, this.repos.usage());
  }

  /**
   * Removes an added provider. Its auto-created token secret is reported in `unused_secrets` when nothing else uses
   * it, and deleted with `deleteSecret` (task VM-65).
   */
  delete(
    ref: string,
    actor: string,
    opts: { deleteSecret?: boolean; ifMatch?: number[] | undefined } = {},
  ): UnusedSecrets & { ok: true } {
    const name = this.resolve(ref);
    this.refuseIntegration(name);
    const row = checkVersion(this.row(name), opts.ifMatch);
    if (row.env) throw HttpError.conflict(`${name} is a built-in or env-configured provider and cannot be removed`);
    // With an integration as the default the record's mark is only what the default falls back to.
    if (row.is_default && !this.integrationDefault())
      throw HttpError.conflict(`${name} is the default provider: make another one the default first`);
    // Every project counts here, the internal one too: removing its provider would break the global controller.
    const used = this.repos.usage({ includeInternal: true }).get(name) ?? 0;
    if (used > 0) throw HttpError.conflict(`${used} project${used === 1 ? '' : 's'} use ${name}`, { projects: used });
    const hosted = this.repos.hostedRepos(name);
    if (hosted.length > 0) {
      const names = hosted.map((r) => `${this.deps.repos.projects.get(r.project_id)?.slug ?? r.project_id}/${r.name}`);
      throw HttpError.conflict(`${name} hosts ${names.join(', ')}: remove those repos from their projects first`, {
        repos: names,
      });
    }
    const result = this.atomic(() => {
      if (row.is_default) this.repos.setDefault(this.initialName() === name ? 'none' : this.initialName());
      this.repos.delete(name);
      this.publish('git_provider.deleted', row, actor, `git provider ${name} removed`);
      const unused = this.deps.inline?.unused([row.token_secret]) ?? [];
      const deleted = opts.deleteSecret && unused.length ? this.deps.inline!.deleteUnused(unused, actor) : [];
      return { unused_secrets: unused.filter((n) => !deleted.includes(n)), deleted_secrets: deleted };
    });
    this.added.delete(name);
    this.checks.delete(name);
    return { ok: true, ...result };
  }

  setDefault(ref: string, actor: string): GitProviderEntry {
    const name = this.resolve(ref);
    const host = this.integration(name);
    if (host) {
      this.forNewProject(name);
      return this.atomic(() => {
        this.deps.integrations!.setDefault(name);
        this.deps.events?.publish({
          type: 'git_provider.default',
          actor,
          summary: `git integration ${name} is the default for new projects`,
          data: { name, kind: host.provider, url: shownUrl(host.url), version: host.version },
        });
        return this.integrationEntry(host, this.repos.usage());
      });
    }
    this.row(name);
    if (!this.get(name)) throw HttpError.conflict(`git provider ${name} is not available on this master`);
    const taken = this.integrationDefault() !== undefined;
    const row = this.repos.setDefault(name)!;
    if (taken) this.deps.integrations!.setDefault(null);
    this.publish('git_provider.default', row, actor, `git provider ${name} is the default for new projects`);
    return this.entry(row, this.repos.usage());
  }

  /** The choices the setup wizard offers on this master (task VM-44): built-ins it has, Gitea when it can add one. */
  setupChoices(): SetupGitKind[] {
    const out: SetupGitKind[] = [];
    if (this.get('builtin')) out.push('builtin');
    if (this.deps.createGitea && this.deps.probeGitea && this.deps.inline) out.push('gitea');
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
    for (let i = 2; this.repos.get(name) || (BUILTIN_KINDS as readonly string[]).includes(name); i++) {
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
    const name = this.defaultName();
    return this.integration(name)?.provider ?? this.default().name;
  }

  /** Records a reachability check of a provider, shown in its list row (`last_check`). */
  noteCheck(name: string, status: { ok: boolean; error?: string | null; version?: string | null }): void {
    this.checks.set(name, {
      ok: status.ok,
      error: status.error ?? null,
      version: status.version ?? null,
      at: new Date().toISOString(),
    });
  }

  /** The provider's status now (`GitProviderInfo` without the poll interval, which the route adds). */
  async check(ref: string) {
    const name = this.resolve(ref);
    const host = this.integration(name);
    const row = host ? { kind: host.provider, url: host.url, owner: host.owner } : this.row(name);
    const git = this.get(name);
    if (!git) throw HttpError.conflict(`git provider ${name} is not available on this master`);
    const status = await git.check();
    this.noteCheck(name, status);
    const entry = host ? this.integrationEntry(host, new Map()) : this.entry(this.row(name), new Map());
    return {
      kind: row.kind,
      ok: status.ok,
      url: shownUrl(status.url ?? row.url),
      owner: status.owner ?? row.owner,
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

  private publish(type: string, row: GitProviderRow, actor: string, summary: string): void {
    this.deps.events?.publish({
      type,
      actor,
      summary,
      data: { name: row.name, kind: row.kind, url: shownUrl(row.url), version: row.version },
    });
  }
}

/** A single fixed provider (tests and embedders that pass their own `git` to `buildApp`). */
export function fixedProjectGit(git: GitProvider): ProjectGit {
  return { forProject: () => git, nameFor: () => git.name, forNewProject: () => ({ name: git.name, git }) };
}
