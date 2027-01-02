/**
 * GitHub on the integration core (SPEC §17.44.3, task VM-830): the `github` integration adapter. Its `git` facet builds
 * the same {@link GitHubProvider} the platform used before (repos, pull requests, merges, rulesets, webhooks, issues,
 * VM-16/VM-781), so added GitHub hosts behave as they did; they are built through it (`extensions.ts`).
 *
 * Auth (owner decision recorded in DECISIONS 2026-12-07): a **personal access token**, classic or fine-grained, on
 * github.com or GitHub Enterprise Server. A GitHub App on the same row (settings `app_id`, extra secret
 * `app_private_key`) only mints per-run installation tokens for MCP servers in run containers (VM-1208, `github-app.ts`).
 * Or auth method **`app`** (VM-1159): the integration is the GitHub App itself — its private key is the secret,
 * settings `app_id`, `owner` (an organisation or user the App is installed on) and optionally `app_installation_id`.
 * Every git call then uses an installation token minted from it (cached until shortly before GitHub's one-hour
 * expiry; nodes clone as `x-access-token`); Test names the App and the installation's account, and the capabilities
 * follow the installation's permissions (`GET /app/installations/:id`). GHCR does not take installation tokens.
 *
 * `detect` asks GitHub nothing that changes state. A classic token's scopes come back in `X-OAuth-Scopes` on every
 * authenticated answer, so the capabilities follow from `/user` alone (`repo` → repos, pushes, pull requests, merges,
 * rulesets and issues; `delete_repo`; `admin:repo_hook` or `repo` → webhooks; `read|write|delete:packages` → GHCR).
 * A fine-grained token has no such header and GitHub cannot list its permissions: reading repos is probed
 * (`/user/repos`), and the write permissions with requests GitHub must refuse (VM-3117: creating without a required
 * field): 403 "not accessible" = the permission is missing, 422 = it is there and nothing was created. Creating repos is
 * asked at the owner's account, the rest at one of its private repos (in a public one some need no permission). What
 * cannot be asked is reported as available with a detail saying GitHub checks it per repo on use, and the test's
 * `permissions_note` lists it. The permissions of the agent ops (`GITHUB_OP_CAPABILITIES`) are all among them, for a
 * git-only integration too: its ops read and comment issues (VM-3184). GitHub mints no repo-scoped tokens from a personal token and has no machine accounts: `scoped_tokens` and
 * `machine_account` are never available (nodes clone and push with this token, runs fetch through the read proxy).
 */
import { githubAppEvents, githubAppPermissions, NO_CHECKS_API, tokenPermissionsNote } from './github-permissions.js';
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationPreset,
  IntegrationTestOutcome,
  RegistryFacet,
} from '@vibem/shared';
import type { RegistryCatalog } from '../registry/catalog.js';
import { ghcrCatalog, ghcrFacet } from '../registry/ghcr-adapter.js';
import { fetchFailure, type FetchLike } from './fetch.js';
import { AppAuthError, GitHubAppTokens } from './github-app.js';
import { GitHubProvider } from './github.js';
import type { GitProvider } from './provider.js';

const TIMEOUT_MS = 10_000;
const UA = 'VibeMachine';

/** github.com as a preset (the web dialog offers it as "GitHub"; the URL may be left out). */
export const GITHUB_PRESET: IntegrationPreset = { id: 'github.com', label: 'GitHub', url: 'https://github.com' };

const UNLISTED = 'fine-grained token: GitHub does not list its permissions; they are checked per repo on use';

/** A permission by its name on GitHub's token page; `missing` undefined = it could not be asked. */
interface TokenPermission {
  permission: string;
  missing: boolean | undefined;
}

type Answer =
  { status: number; message: string; body: unknown; scopes: string | null; rateLimited: boolean } | { error: string };

export interface GitHubAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** The REST base of a GitHub web URL: api.github.com for github.com, `<url>/api/v3` for Enterprise Server. */
export function githubApiBase(url: string | null | undefined): string {
  const web = (url || 'https://github.com').replace(/\/+$/, '');
  let host: string;
  try {
    host = new URL(web).hostname.toLowerCase();
  } catch {
    return `${web}/api/v3`;
  }
  if (host === 'github.com' || host === 'www.github.com') return 'https://api.github.com';
  return host.startsWith('api.') ? web : `${web}/api/v3`;
}

export class GitHubIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'github';
  /** The spec's kinds for GitHub (git hosting, GHCR, its issues). */
  readonly kinds: readonly IntegrationKind[] = ['git', 'registry', 'tracker'];
  readonly authMethods = ['token', 'app'] as const;
  readonly capabilities = { dryRun: true };
  /** github.com is the default; a URL is only needed for GitHub Enterprise Server. */
  readonly needsUrl = false;
  readonly presets: readonly IntegrationPreset[] = [GITHUB_PRESET];
  readonly facets = {
    git: (cfg: IntegrationConfig): GitProvider =>
      new GitHubProvider({
        url: cfg.url || 'https://github.com',
        ...(ownerOf(cfg) ? { owner: ownerOf(cfg)! } : {}),
        // Read on every call: a vault-backed config sees rotations (and may switch to an App, VM-1159).
        token: () =>
          cfg.auth.method === 'app' ? this.runTokens.installationToken(cfg) : (cfg.auth.secret ?? undefined),
        app: () => cfg.auth.method === 'app',
        tokenRefused: (token) => this.runTokens.forgetToken(token),
        // The installation's permissions for the provider test (VM-1420), asked with the App's JWT.
        describeApp: () => this.runTokens.describe(cfg),
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
        ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
      }),
    // GHCR (VM-836): the same token and owner serve the container registry (github.com only).
    registry: (cfg: IntegrationConfig): RegistryFacet => ghcrFacet(cfg, this.ghcr),
  };
  private readonly ghcr: RegistryCatalog;
  /** Per-run tokens from a GitHub App on the integration (VM-1208); a personal token alone cannot mint. */
  readonly runTokens: GitHubAppTokens;

  constructor(private readonly opts: GitHubAdapterOptions = {}) {
    this.runTokens = new GitHubAppTokens({
      apiBase: githubApiBase,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    this.ghcr = ghcrCatalog({
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private async call(
    cfg: IntegrationConfig,
    path: string,
    /** `probe`: a POST with an empty body, for endpoints with required fields only (nothing is ever created). */
    opts: { auth?: boolean; probe?: boolean } = {},
  ): Promise<Answer> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': UA,
    };
    if (opts.probe) headers['content-type'] = 'application/json';
    if (opts.auth !== false && cfg.auth.secret) headers.authorization = `Bearer ${cfg.auth.secret}`;
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${githubApiBase(cfg.url)}${path}`, {
        method: opts.probe ? 'POST' : 'GET',
        headers,
        ...(opts.probe ? { body: '{}' } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      return { error: `GitHub is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const message =
      body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
        ? body.message.slice(0, 200)
        : '';
    return {
      status: res.status,
      message,
      body,
      scopes: res.headers.get('x-oauth-scopes'),
      rateLimited: (res.status === 403 || res.status === 429) && /rate limit/i.test(message),
    };
  }

  /** `/user`: who the token is and its classic scopes (null = fine-grained); `revoked` on 401. */
  private async whoami(
    cfg: IntegrationConfig,
  ): Promise<{ login: string; scopes: string[] | null } | { error: string; reachable: boolean; revoked: boolean }> {
    if (!cfg.auth.secret) return { error: 'no GitHub token set', reachable: true, revoked: false };
    const a = await this.call(cfg, '/user');
    if ('error' in a) return { error: a.error, reachable: false, revoked: false };
    if (a.status === 401) {
      return { error: 'GitHub rejected the token (401): revoked, expired or wrong', reachable: true, revoked: true };
    }
    if (a.rateLimited) return { error: 'GitHub rate limit reached; try again later', reachable: true, revoked: false };
    const login = (a.body as { login?: unknown } | undefined)?.login;
    if (a.status !== 200 || typeof login !== 'string') {
      return {
        error: `GitHub answered ${a.status} for /user${a.message ? `: ${a.message}` : ''} (is the URL a GitHub server?)`,
        reachable: true,
        revoked: false,
      };
    }
    const scopes =
      a.scopes === null
        ? null
        : a.scopes
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
    return { login, scopes };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    if (cfg.auth.method === 'app') return this.appCapabilities(cfg, await this.runTokens.describe(cfg));
    const me = await this.whoami(cfg);
    if ('error' in me) throw new Error(me.error);
    return (await this.capabilitiesOf(cfg, me)).capabilities;
  }

  private async capabilitiesOf(
    cfg: IntegrationConfig,
    { login, scopes }: { login: string; scopes: string[] | null },
  ): Promise<{ capabilities: IntegrationCapability[]; untested: string[] }> {
    const untested = new Set<string>();
    const ok = (name: string, detail: string | null = null): IntegrationCapability => ({
      name,
      ok: true,
      missing_scopes: [],
      detail,
    });
    const no = (name: string, missing: string[], detail: string | null = null): IntegrationCapability => ({
      name,
      ok: false,
      missing_scopes: missing,
      detail,
    });
    const never = (name: string, detail: string) => no(name, [], detail);
    const noRunTokens = 'GitHub mints no repo-scoped tokens from a personal token: nodes clone and push with it';
    const noMachine = 'GitHub has no machine accounts for a personal token';
    let need: (name: string, any: string[], missing: string) => IntegrationCapability;
    if (scopes === null) {
      // Fine-grained token (or an App token): permissions are per repository and not listed by GitHub.
      const repos = await this.call(cfg, '/user/repos?per_page=1');
      const readable = !('error' in repos) && repos.status === 200;
      const asked = await this.fineGrainedPermissions(cfg, login);
      need = (name) => {
        if (name === 'repos.read') {
          return readable ? ok(name) : no(name, [], 'the token cannot list repositories (Metadata: read)');
        }
        const p = asked[name];
        if (p?.missing === undefined) {
          if (p) untested.add(p.permission);
          return ok(name, p ? `${p.permission} not tested: ${UNLISTED}` : UNLISTED);
        }
        if (!p.missing) return ok(name);
        // No fine-grained token can have it: nothing to grant, so no missing scope.
        return name === 'check_runs'
          ? no(name, [], `${NO_CHECKS_API}: use a GitHub App or a classic token`)
          : no(name, [p.permission]);
      };
    } else {
      const has = new Set(scopes);
      // Write scopes include their read ones (write:packages → read:packages).
      if (has.has('write:packages')) has.add('read:packages');
      if (has.has('admin:repo_hook')) has.add('write:repo_hook');
      need = (name, any, missing) => (any.some((s) => has.has(s)) ? ok(name) : no(name, [missing]));
    }
    const out: IntegrationCapability[] = [];
    if (this.has(cfg, 'git')) {
      out.push(
        need('repos.read', ['repo', 'public_repo'], 'repo'),
        need('repos.create', ['repo', 'public_repo'], 'repo'),
        need('repos.delete', ['delete_repo'], 'delete_repo'),
        need('push', ['repo', 'public_repo'], 'repo'),
        never('scoped_tokens', noRunTokens),
        need('branch_protection', ['repo'], 'repo'),
        need('merge', ['repo', 'public_repo'], 'repo'),
        need('pull_requests', ['repo', 'public_repo'], 'repo'),
        need('webhooks', ['repo', 'write:repo_hook'], 'admin:repo_hook'),
        need('push_events', ['repo', 'write:repo_hook'], 'admin:repo_hook'),
        need('deploy_keys', ['repo'], 'repo'),
        need('rulesets.read', ['repo', 'public_repo'], 'repo'),
        need('ci.read', ['repo', 'public_repo'], 'repo'),
        need('ci.write', ['repo', 'public_repo'], 'repo'),
        need('check_runs', ['repo', 'public_repo'], 'repo'),
        need('commit_statuses', ['repo', 'public_repo', 'repo:status'], 'repo'),
        never('machine_account', noMachine),
      );
      // Pushing .github/workflows needs it; no request asks for it without a push.
      if (scopes === null) untested.add('Workflows: write');
    }
    // A git host's issue ops (issue.list, issue.comment, …) work without the tracker kind (VM-3184).
    if (this.has(cfg, 'git') || this.has(cfg, 'tracker')) {
      out.push(
        need('issues.read', ['repo', 'public_repo'], 'repo'),
        need('issues.write', ['repo', 'public_repo'], 'repo'),
        need('comments', ['repo', 'public_repo'], 'repo'),
        need('labels', ['repo', 'public_repo'], 'repo'),
      );
      if (!out.some((c) => c.name === 'webhooks'))
        out.push(need('webhooks', ['repo', 'write:repo_hook'], 'admin:repo_hook'));
    }
    if (this.has(cfg, 'registry')) {
      out.push(
        need('registry.pull', ['read:packages'], 'read:packages'),
        need('registry.push', ['write:packages'], 'write:packages'),
        need('registry.delete', ['delete:packages'], 'delete:packages'),
        need('registry.catalog', ['read:packages'], 'read:packages'),
      );
    }
    return { capabilities: out, untested: [...untested] };
  }

  /**
   * What a fine-grained token may do (VM-3117), by capability: the permission it needs and whether the token lacks it;
   * undefined when it could not be asked (no private repo of the owner, another answer).
   */
  private async fineGrainedPermissions(
    cfg: IntegrationConfig,
    login: string,
  ): Promise<Readonly<Record<string, TokenPermission>>> {
    const owner = ownerOf(cfg) ?? login;
    const own = owner.toLowerCase() === login.toLowerCase();
    const list = await this.call(cfg, '/user/repos?visibility=private&per_page=100');
    const rows = !('error' in list) && Array.isArray(list.body) ? (list.body as Record<string, unknown>[]) : [];
    const repo = rows.find(
      (r) =>
        typeof r.name === 'string' &&
        r.archived !== true &&
        String((r.owner as { login?: unknown } | null)?.login).toLowerCase() === owner.toLowerCase(),
    );
    const at = repo ? `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(String(repo.name))}` : null;
    const lacks = async (path: string | null, probe = true): Promise<boolean | undefined> => {
      if (!path) return undefined;
      const a = await this.call(cfg, path, { probe });
      if ('error' in a) return undefined;
      if (a.status === 403 && /not accessible by personal access token/i.test(a.message)) return true;
      return a.status === (probe ? 422 : 200) ? false : undefined;
    };
    const branch = typeof repo?.default_branch === 'string' ? repo.default_branch : null;
    const commit = at && branch ? `${at}/commits/${branch.split('/').map(encodeURIComponent).join('/')}` : null;
    // Starting a workflow needs a `ref`: asked without one at a real workflow, as GitHub may look it up first.
    const actions = async (): Promise<[read: boolean | undefined, write: boolean | undefined]> => {
      if (!at) return [undefined, undefined];
      const read = await lacks(`${at}/actions/runs?per_page=1`, false);
      if (read) return [true, true];
      const a = await this.call(cfg, `${at}/actions/workflows?per_page=1`);
      const id = 'error' in a ? undefined : (a.body as { workflows?: { id?: unknown }[] } | null)?.workflows?.[0]?.id;
      return [read, await lacks(typeof id === 'number' ? `${at}/actions/workflows/${id}/dispatches` : null)];
    };
    const [
      create,
      contents,
      pulls,
      issuesRead,
      issues,
      rulesets,
      admin,
      hooks,
      checks,
      statuses,
      [actionsRead, actionsWrite],
    ] = await Promise.all([
      lacks(own ? '/user/repos' : `/orgs/${encodeURIComponent(owner)}/repos`),
      lacks(at && `${at}/git/refs`),
      lacks(at && `${at}/pulls`),
      lacks(at && `${at}/issues?per_page=1`, false),
      lacks(at && `${at}/issues`),
      lacks(at && `${at}/rulesets?per_page=1`, false),
      lacks(at && `${at}/rulesets`),
      // Read only: a hook has no field GitHub documents as required, so an empty one is not asked for.
      lacks(at && `${at}/hooks?per_page=1`, false),
      lacks(commit && `${commit}/check-runs?per_page=1`, false),
      lacks(commit && `${commit}/status?per_page=1`, false),
      actions(),
    ]);
    const need = (permission: string, missing: boolean | undefined): TokenPermission => ({ permission, missing });
    const administration = need('Administration: write', admin);
    const push = need('Contents: write', contents);
    const issuesWrite = need('Issues: write', issues);
    // Reading hooks says nothing about writing them: only a refusal is certain.
    const webhooks = need('Webhooks: write', hooks || undefined);
    return {
      'repos.create': need('Administration: write (or Repository creation: write)', create),
      'repos.delete': administration,
      branch_protection: administration,
      deploy_keys: administration,
      'rulesets.read': need('Administration: read', rulesets),
      push,
      merge: push,
      pull_requests: need('Pull requests: write', pulls),
      'issues.read': need('Issues: read', issuesRead),
      'issues.write': issuesWrite,
      comments: issuesWrite,
      labels: issuesWrite,
      'ci.read': need('Actions: read', actionsRead),
      'ci.write': need('Actions: write', actionsWrite),
      check_runs: need('Checks: read', checks),
      commit_statuses: need('Commit statuses: read', statuses),
      webhooks,
      push_events: webhooks,
    };
  }

  /**
   * Capabilities of an `app` integration from its installation's permissions (VM-1159): `contents` read/write → repos
   * and pushes, `administration: write` → creating/deleting repos, rulesets and deploy keys, `pull_requests: write`,
   * `repository_hooks: write` → webhooks, `issues`, `actions` → CI runs, `checks`, `statuses`; GHCR does not take installation tokens.
   */
  private appCapabilities(
    cfg: IntegrationConfig,
    inst: { permissions: Readonly<Record<string, string>>; personal: boolean },
  ): IntegrationCapability[] {
    const perms = inst.permissions;
    const at = (p: string, level: 'read' | 'write') =>
      perms[p] === 'write' || perms[p] === 'admin' || (level === 'read' && perms[p] === 'read');
    const cap = (name: string, p: string, level: 'read' | 'write'): IntegrationCapability =>
      at(p, level)
        ? { name, ok: true, missing_scopes: [], detail: null }
        : { name, ok: false, missing_scopes: [`${p}: ${level}`], detail: null };
    const never = (name: string, detail: string): IntegrationCapability => ({
      name,
      ok: false,
      missing_scopes: [],
      detail,
    });
    const out: IntegrationCapability[] = [];
    if (this.has(cfg, 'git')) {
      out.push(
        at('contents', 'read') || at('metadata', 'read')
          ? { name: 'repos.read', ok: true, missing_scopes: [], detail: null }
          : cap('repos.read', 'contents', 'read'),
        inst.personal
          ? never('repos.create', 'a GitHub App creates repos only in an organisation: use a personal access token')
          : cap('repos.create', 'administration', 'write'),
        cap('repos.delete', 'administration', 'write'),
        cap('push', 'contents', 'write'),
        never(
          'scoped_tokens',
          'nodes clone and push with the installation token (repo-scoped tokens are only minted for MCP servers in runs)',
        ),
        cap('branch_protection', 'administration', 'write'),
        cap('merge', 'contents', 'write'),
        cap('pull_requests', 'pull_requests', 'write'),
        cap('webhooks', 'repository_hooks', 'write'),
        cap('push_events', 'repository_hooks', 'write'),
        cap('deploy_keys', 'administration', 'write'),
        cap('rulesets.read', 'administration', 'read'),
        cap('ci.read', 'actions', 'read'),
        cap('ci.write', 'actions', 'write'),
        cap('check_runs', 'checks', 'read'),
        cap('commit_statuses', 'statuses', 'read'),
        never('machine_account', 'a GitHub App acts as its own bot; there are no machine accounts'),
      );
    }
    if (this.has(cfg, 'git') || this.has(cfg, 'tracker')) {
      out.push(
        cap('issues.read', 'issues', 'read'),
        cap('issues.write', 'issues', 'write'),
        cap('comments', 'issues', 'write'),
        cap('labels', 'issues', 'write'),
      );
      if (!out.some((c) => c.name === 'webhooks')) out.push(cap('webhooks', 'repository_hooks', 'write'));
    }
    if (this.has(cfg, 'registry')) {
      const ghcr = 'GHCR does not take GitHub App installation tokens: use a classic personal token for the registry';
      for (const n of ['registry.pull', 'registry.push', 'registry.delete', 'registry.catalog'])
        out.push(never(n, ghcr));
    }
    return out;
  }

  private has(cfg: IntegrationConfig, kind: IntegrationKind): boolean {
    return cfg.kinds.length === 0 || cfg.kinds.includes(kind);
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    // /meta is public: reachability first, and GitHub Enterprise Server's version (github.com has none).
    const meta = await this.call(cfg, '/meta', { auth: false });
    if ('error' in meta) return { ok: false, reachable: false, capabilities: [], error: meta.error };
    const installed = (meta.body as { installed_version?: unknown } | undefined)?.installed_version;
    const version = typeof installed === 'string' ? installed : null;
    if (cfg.auth.method === 'app') {
      try {
        const inst = await this.runTokens.describe(cfg);
        // The installation token itself must work too (the git facet's every call).
        await this.runTokens.installationToken(cfg);
        return {
          ok: true,
          reachable: true,
          version,
          identity: `${inst.app ?? 'GitHub App'} (App installation ${inst.id}${inst.account ? ` on ${inst.account}` : ''})`,
          capabilities: this.appCapabilities(cfg, inst),
          permissions: githubAppPermissions(inst.permissions, cfg.kinds),
          app_events: githubAppEvents(inst.events ?? []),
          error: null,
        };
      } catch (err) {
        return { ok: false, reachable: true, version, capabilities: [], error: (err as Error).message.slice(0, 300) };
      }
    }
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, reachable: me.reachable, version, capabilities: [], error: me.error };
    const owner = ownerOf(cfg);
    if (owner && owner.toLowerCase() !== me.login.toLowerCase()) {
      const missing = await this.ownerMissing(cfg, owner, me.login);
      if (missing) return { ok: false, reachable: true, version, identity: me.login, capabilities: [], error: missing };
    }
    const { capabilities, untested } = await this.capabilitiesOf(cfg, me);
    return {
      ok: true,
      reachable: true,
      version,
      identity: me.scopes === null ? `${me.login} (fine-grained token)` : me.login,
      capabilities,
      permissions_note:
        tokenPermissionsNote(me.scopes) +
        (untested.length ? `; not tested, GitHub checks them on use: ${untested.join(', ')}` : ''),
      error: null,
    };
  }

  /** The configured owner is an organisation (or the token user); another user cannot own project repos. */
  private async ownerMissing(cfg: IntegrationConfig, owner: string, me: string): Promise<string | null> {
    const a = await this.call(cfg, `/users/${encodeURIComponent(owner)}`);
    if ('error' in a) return a.error;
    if (a.status === 404) return `GitHub owner "${owner}" does not exist`;
    const type = (a.body as { type?: unknown } | undefined)?.type;
    if (a.status === 200 && type === 'User') {
      return `GitHub creates repos only for the token user (${me}) or an organisation; ${owner} is another user`;
    }
    return null;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    if (cfg.auth.method === 'app') {
      try {
        await this.runTokens.installationToken(cfg);
        return { ok: true, error: null };
      } catch (err) {
        return { ok: false, error: (err as Error).message.slice(0, 300), revoked: err instanceof AppAuthError };
      }
    }
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, error: me.error, revoked: me.revoked };
    return { ok: true, error: null };
  }
}

function ownerOf(cfg: IntegrationConfig): string | undefined {
  const o = cfg.settings.owner;
  return typeof o === 'string' && o.trim() ? o.trim() : undefined;
}
