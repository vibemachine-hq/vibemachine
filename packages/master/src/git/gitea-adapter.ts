/**
 * Gitea on the integration core (SPEC §17.44.3, task VM-828): the `gitea` integration adapter. Its `git` facet builds
 * the same {@link GiteaProvider} the platform used before (repos, per-run credentials, merges, pull requests, branch
 * protection, webhooks, issues), so runs, merges and webhooks behave as they did; the env Gitea and every Gitea the owner
 * adds are built through it (`extensions.ts`).
 *
 * `detect` reads what the token may do without changing anything: Gitea checks token scopes before it looks up the
 * target, so a request against a repo or package that cannot exist (`vibem~probe`: `~` is not allowed in their names)
 * answers 403 `token does not have at least one of required scope(s): [write:repository]` without the scope and 404
 * (or 422 for an empty create body) with it. Site-admin rights (machine accounts, per-run tokens) come from `/user`.
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationTestOutcome,
  RegistryFacet,
  RunTokenMinter,
} from '@vibem/shared';
import { httpRegistryCatalog, type RegistryCatalog } from '../registry/catalog.js';
import { giteaRegistryFacet } from '../registry/facet.js';
import { probeService, type ServiceProbe } from '../outages/probe.js';
import { CLONE_HOST_TIMEOUT_MS, cloneHostProblem, clonesFromUrl } from './clone-host.js';
import { fetchFailure, type FetchLike } from './fetch.js';
import { GiteaProvider, type GiteaProviderOptions } from './gitea.js';
import type { GitProvider } from './provider.js';

const TIMEOUT_MS = 10_000;

/** The machine-account principal of a run's MCP token (VM-1207): one account per run, removed at run end. */
export function runTokenPrincipal(runId: string): string {
  return `mcp-${runId.toLowerCase()}`;
}
/** A repo/package name Gitea never accepts: probes against it change nothing whatever the token may do. */
const PROBE = 'vibem~probe';
const SCOPE_MESSAGE = /required scope\(s\)[^[]*\[([^\]]*)\]/;

type Answer = { status: number; message: string; body: unknown } | { error: string };

/** What one probe found: the scope is there, missing (named), or the call failed otherwise. */
type Probe = { ok: true } | { ok: false; missing: string[]; detail: string | null };

/** Options of the adapter; `fetch` is injected by tests (recorded fixtures) and the IT. */
export interface GiteaAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Asks whether the advertised clone host answers (VM-3176). */
  probe?: ServiceProbe;
}

/** The provider options a facet call or the platform passes (token read on every call, like before). */
export type GiteaConnection = Pick<GiteaProviderOptions, 'url' | 'owner' | 'token' | 'cloneFromUrl'>;

export class GiteaIntegrationAdapter implements IntegrationAdapter {
  readonly name: string = 'gitea';
  /** The product in messages (Forgejo shares this adapter's code, VM-829). */
  protected readonly label: string = 'Gitea';
  /** The spec's kinds for Gitea (git hosting, its package registry, its issues). */
  readonly kinds: readonly IntegrationKind[] = ['git', 'registry', 'tracker'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly facets = {
    git: (cfg: IntegrationConfig): GitProvider =>
      this.connect({
        url: cfg.url ?? '',
        ...(ownerOf(cfg) ? { owner: ownerOf(cfg)! } : {}),
        // Read on every call: a config whose secret is a getter (the platform's vault-backed one) sees rotations.
        token: () => cfg.auth.secret ?? undefined,
        cloneFromUrl: () => clonesFromUrl(cfg),
      }),
    // Its package registry (VM-834): images under the owner at `<url>/v2/`, the token (or `extra.registry`) as login.
    registry: (cfg: IntegrationConfig): RegistryFacet => giteaRegistryFacet(cfg, this.registryCatalog),
  };
  private readonly registryCatalog: RegistryCatalog;

  /**
   * Per-run tokens (task VM-1207, SPEC §17.44.6 "Exception") through the provider's machine accounts: each run gets its
   * own machine account for the principal `mcp-<run id>` (site-admin token needed, like per-run git tokens) as a collaborator on the run
   * project's repos — read, or write with writes — and one token with the matching scopes. Gitea tokens never expire,
   * so the revoke deletes the whole account (its tokens and collaborator rights go with it).
   */
  readonly runTokens: RunTokenMinter = {
    mint: async (cfg, req) => {
      if (req.repos.length === 0) {
        throw new Error(`the run has no repo on this ${this.label} integration: nothing to scope a token to`);
      }
      const access = req.write ? 'write' : 'read';
      const principal = runTokenPrincipal(req.run_id);
      const minted = await (this.facets.git(cfg) as GiteaProvider).issueScopedToken({
        principal,
        repos: req.repos.map((name) => ({ name, access })),
        tokenName: 'mcp',
        scope: access,
      });
      return { token: minted.token, ref: principal, expires_at: null };
    },
    revoke: async (cfg, ref) => {
      const git = this.facets.git(cfg) as GiteaProvider;
      if (await git.revokePrincipal(ref)) return;
      // false: gone already (fine), or the token is no longer a site admin (the account and its token stay).
      if ((await git.machineAccount(ref)) === null) {
        throw new Error(`${this.label} needs a site-admin token to remove the run's account ${ref}`);
      }
    },
  };

  constructor(protected readonly opts: GiteaAdapterOptions = {}) {
    this.registryCatalog = httpRegistryCatalog(opts.fetch ? { fetch: opts.fetch } : {});
  }

  /** The Gitea provider for a connection (the platform's env and added Gitea instances, task 411). */
  connect(conn: GiteaConnection): GitProvider {
    return new GiteaProvider({
      ...conn,
      label: this.label,
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
    });
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  protected async call(
    cfg: IntegrationConfig,
    method: string,
    path: string,
    opts: { auth?: boolean; body?: unknown; root?: string } = {},
  ): Promise<Answer> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.auth !== false && cfg.auth.secret) headers.authorization = `token ${cfg.auth.secret}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const base = (cfg.url ?? '').replace(/\/+$/, '');
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${base}${opts.root ?? '/api/v1'}${path}`, {
        method,
        headers,
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      return { error: `${this.label} is unreachable (${fetchFailure(err, this.timeoutMs)})` };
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
    return { status: res.status, message, body };
  }

  private async probe(cfg: IntegrationConfig, method: string, path: string, body?: unknown): Promise<Probe> {
    return classify(await this.call(cfg, method, path, body === undefined ? {} : { body }), method, path, this.label);
  }

  /** `/user`: who the token is; `revoked` when Gitea rejects the token itself. */
  private async whoami(
    cfg: IntegrationConfig,
  ): Promise<{ login: string; admin: boolean } | { error: string; reachable: boolean; revoked: boolean }> {
    if (!cfg.auth.secret) return { error: `no ${this.label} token set`, reachable: true, revoked: false };
    const a = await this.call(cfg, 'GET', '/user');
    if ('error' in a) return { error: a.error, reachable: false, revoked: false };
    if (a.status === 401) {
      return {
        error: `${this.label} rejected the token (401): revoked, expired or wrong`,
        reachable: true,
        revoked: true,
      };
    }
    if (a.status === 403) {
      const scopes = SCOPE_MESSAGE.exec(a.message)?.[1];
      return {
        error: scopes
          ? `the token lacks ${scopes} (${this.label} needs it to name the token user)`
          : `${this.label} refused /user (403)`,
        reachable: true,
        revoked: false,
      };
    }
    const b = a.body as { login?: unknown; is_admin?: unknown } | undefined;
    if (a.status !== 200 || typeof b?.login !== 'string') {
      return {
        error: `${this.label} answered ${a.status} for /user (is the URL a ${this.label} server?)`,
        reachable: true,
        revoked: false,
      };
    }
    return { login: b.login, admin: b.is_admin === true };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const me = await this.whoami(cfg);
    if ('error' in me) throw new Error(me.error);
    return this.capabilitiesOf(cfg, me);
  }

  private async capabilitiesOf(
    cfg: IntegrationConfig,
    me: { login: string; admin: boolean },
  ): Promise<IntegrationCapability[]> {
    const user = encodeURIComponent(me.login);
    const owner = ownerOf(cfg);
    const [repoRead, repoWrite, create, issueRead, issueWrite, pkgRead, pkgWrite, admin] = await Promise.all([
      this.probe(cfg, 'GET', '/user/repos?limit=1'),
      this.probe(cfg, 'POST', `/repos/${user}/${PROBE}/hooks`, {}),
      this.createProbe(cfg, me, owner),
      this.probe(cfg, 'GET', '/repos/issues/search?limit=1'),
      this.probe(cfg, 'POST', `/repos/${user}/${PROBE}/issues`, {}),
      this.probe(cfg, 'GET', `/packages/${user}?limit=1`),
      this.probe(cfg, 'DELETE', `/packages/${user}/generic/${PROBE}/0`),
      me.admin
        ? this.probe(cfg, 'POST', '/admin/users', {})
        : Promise.resolve<Probe>({
            ok: false,
            missing: [],
            detail: `needs a ${this.label} site-admin token (regular mode: nodes clone and push with this token)`,
          }),
    ]);
    const cap = (name: string, ...needs: Probe[]): IntegrationCapability => {
      const failed = needs.filter((p): p is Extract<Probe, { ok: false }> => !p.ok);
      if (failed.length === 0) return { name, ok: true, missing_scopes: [], detail: null };
      return {
        name,
        ok: false,
        missing_scopes: [...new Set(failed.flatMap((f) => f.missing))],
        detail:
          failed
            .map((f) => f.detail)
            .filter(Boolean)
            .join('; ') || null,
      };
    };
    const out: IntegrationCapability[] = [];
    if (this.has(cfg, 'git')) {
      out.push(
        cap('repos.read', repoRead),
        cap('repos.create', create),
        cap('repos.delete', repoWrite),
        cap('push', repoWrite),
        cap('scoped_tokens', admin, repoWrite),
        cap('branch_protection', repoWrite),
        cap('merge', repoWrite),
        cap('pull_requests', repoWrite),
        cap('webhooks', repoWrite),
        cap('push_events', repoWrite),
        cap('deploy_keys', repoWrite),
        cap('machine_account', admin),
      );
    }
    if (this.has(cfg, 'tracker')) {
      out.push(
        cap('issues.read', issueRead),
        cap('issues.write', issueWrite),
        cap('comments', issueWrite),
        cap('labels', issueWrite),
      );
      if (!out.some((c) => c.name === 'webhooks')) out.push(cap('webhooks', repoWrite));
    }
    if (this.has(cfg, 'registry')) {
      out.push(
        cap('registry.pull', pkgRead),
        cap('registry.push', pkgWrite),
        cap('registry.delete', pkgWrite),
        cap('registry.catalog', pkgRead),
      );
    }
    return out;
  }

  /** Whether the integration serves `kind` (an integration may use only some of the adapter's kinds). */
  private has(cfg: IntegrationConfig, kind: IntegrationKind): boolean {
    return cfg.kinds.length === 0 || cfg.kinds.includes(kind);
  }

  /** Creating repos where the provider creates them: the token user, an organisation, or (site admin) another user. */
  private async createProbe(
    cfg: IntegrationConfig,
    me: { login: string; admin: boolean },
    owner: string | undefined,
  ): Promise<Probe> {
    if (!owner || owner === me.login) return this.probe(cfg, 'POST', '/user/repos', {});
    const path = `/orgs/${encodeURIComponent(owner)}/repos`;
    const org = await this.call(cfg, 'POST', path, { body: {} });
    if ('error' in org || org.status !== 404) return classify(org, 'POST', path, this.label);
    // Not an organisation: a user, whose repos only a site admin creates.
    if (!me.admin) {
      return { ok: false, missing: [], detail: `creating repos for the user ${owner} needs a site-admin token` };
    }
    return this.probe(cfg, 'POST', `/admin/users/${encodeURIComponent(owner)}/repos`, {});
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    if (!cfg.url) return { ok: false, reachable: false, capabilities: [], error: `no ${this.label} URL set` };
    // The version is public; a wrong token would make Gitea refuse even it (401), so it is asked without one.
    const v = await this.call(cfg, 'GET', '/version', { auth: false });
    if ('error' in v) return { ok: false, reachable: false, capabilities: [], error: v.error };
    const version =
      v.status === 200 && typeof (v.body as { version?: unknown })?.version === 'string'
        ? (v.body as { version: string }).version
        : null;
    const wrong = await this.serverProblem(cfg, version);
    if (wrong) return { ok: false, reachable: true, version, capabilities: [], error: wrong };
    const me = await this.whoami(cfg);
    if ('error' in me) {
      return { ok: false, reachable: me.reachable, version, capabilities: [], error: me.error };
    }
    const owner = ownerOf(cfg);
    if (owner && owner !== me.login) {
      const missing = await this.ownerMissing(cfg, owner);
      if (missing) return { ok: false, reachable: true, version, identity: me.login, capabilities: [], error: missing };
    }
    const capabilities = await this.capabilitiesOf(cfg, me);
    const clone = await this.cloneProblem(cfg);
    return {
      ok: true,
      reachable: true,
      version,
      identity: me.admin ? `${me.login} (site admin)` : me.login,
      capabilities,
      error: null,
      ...(clone ? { warnings: [clone] } : {}),
    };
  }

  /**
   * Whether the clone address the server advertises is out of the master's reach (VM-3176): read from one of its repos,
   * on a server without any from the issuer of its public OpenID configuration, which is `ROOT_URL` too.
   */
  private async cloneProblem(cfg: IntegrationConfig): Promise<string | null> {
    if (!this.has(cfg, 'git') || clonesFromUrl(cfg)) return null;
    const repos = await this.call(cfg, 'GET', '/user/repos?limit=1');
    let advertised: unknown;
    if (!('error' in repos) && repos.status === 200 && Array.isArray(repos.body)) {
      advertised = (repos.body[0] as { clone_url?: unknown } | undefined)?.clone_url;
    }
    if (typeof advertised !== 'string') {
      const openid = await this.call(cfg, 'GET', '/.well-known/openid-configuration', { auth: false, root: '' });
      if (!('error' in openid)) advertised = (openid.body as { issuer?: unknown } | null | undefined)?.issuer;
    }
    return cloneHostProblem({
      provider: this.name,
      advertised: typeof advertised === 'string' ? advertised : null,
      known: cfg.url,
      probe: this.opts.probe ?? probeService(CLONE_HOST_TIMEOUT_MS),
    });
  }

  /** Why the server at the URL is not this adapter's product (its public version tells); null = fine or unknown. */
  protected serverProblem(_cfg: IntegrationConfig, _version: string | null): Promise<string | null> {
    return Promise.resolve(null);
  }

  /** The configured owner exists as an organisation or a user; else why not (like `GiteaProvider.check`). */
  private async ownerMissing(cfg: IntegrationConfig, owner: string): Promise<string | null> {
    const o = encodeURIComponent(owner);
    const org = await this.call(cfg, 'GET', `/orgs/${o}`);
    if ('error' in org) return org.error;
    if (org.status !== 404) return null;
    const user = await this.call(cfg, 'GET', `/users/${o}`);
    if ('error' in user) return user.error;
    return user.status === 404 ? `${this.label} owner "${owner}" does not exist` : null;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    if (!cfg.url) return { ok: false, error: `no ${this.label} URL set` };
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, error: me.error, revoked: me.revoked };
    return { ok: true, error: null };
  }
}

/** A probe's answer: 403 naming scopes = missing; another refusal = not possible (detail); anything else = ok. */
function classify(a: Answer, method: string, path: string, label = 'Gitea'): Probe {
  if ('error' in a) return { ok: false, missing: [], detail: a.error };
  if (a.status === 403 || a.status === 401) {
    const scopes = SCOPE_MESSAGE.exec(a.message)?.[1];
    if (scopes !== undefined) {
      return { ok: false, missing: scopes.split(/[\s,]+/).filter(Boolean), detail: `token lacks ${scopes}` };
    }
    return { ok: false, missing: [], detail: `${label} refused ${method} ${path.split('?')[0]} (${a.status})` };
  }
  if (a.status >= 500) return { ok: false, missing: [], detail: `${label} error ${a.status}` };
  return { ok: true };
}

function ownerOf(cfg: IntegrationConfig): string | undefined {
  const o = cfg.settings.owner;
  return typeof o === 'string' && o.trim() ? o.trim() : undefined;
}
