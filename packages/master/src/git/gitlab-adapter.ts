/**
 * GitLab on the integration core (SPEC §17.44.3, task VM-831): the `gitlab` integration adapter for gitlab.com and
 * self-managed GitLab. Its `git` facet builds the same {@link GitLabProvider} the platform used before (repos in a
 * namespace, merge requests, merges, protected branches, project hooks, issues, VM-16/VM-781); added GitLab hosts are
 * built through it (`extensions.ts`).
 *
 * Auth: an access token — personal, group or project access token — sent as `PRIVATE-TOKEN`. `detect` changes
 * nothing: `GET /personal_access_tokens/self` names the token's own scopes (all three token kinds answer it), so the
 * capabilities follow from them (`api` → everything over the API; `read_api` → reads; `write_repository` → git push;
 * `read_registry`/`write_registry` → the container registry). `scoped_tokens` and `machine_account` are never
 * available: nodes clone and push with this token, runs fetch through the read proxy, and GitLab has no machine
 * accounts. Per-run project access tokens are minted only for MCP servers inside run containers (`runTokens`, VM-1206).
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationPreset,
  IntegrationTestOutcome,
  RegistryFacet,
  RunTokenMinter,
} from '@vibem/shared';
import { z } from 'zod';
import type { RegistryCatalog } from '../registry/catalog.js';
import { probeService, type ServiceProbe } from '../outages/probe.js';
import { CLONE_HOST_TIMEOUT_MS, cloneHostProblem, clonesFromUrl } from './clone-host.js';
import { fetchFailure, type FetchLike } from './fetch.js';
import { gitlabRegistryCatalog, gitlabRegistryFacet } from './gitlab-registry.js';
import { GitLabProvider } from './gitlab.js';
import type { GitProvider } from './provider.js';

const TIMEOUT_MS = 10_000;

/** gitlab.com as a preset (the web dialog offers it as "GitLab.com"). */
export const GITLAB_PRESET: IntegrationPreset = { id: 'gitlab.com', label: 'GitLab.com', url: 'https://gitlab.com' };

type Answer = { status: number; message: string; body: unknown } | { error: string };

export interface GitLabAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Asks whether the advertised clone host answers (VM-3176). */
  probe?: ServiceProbe;
}

/** A GitLab web URL (gitlab.com when none) without a trailing slash. */
const webBase = (url: string | null | undefined) => (url || 'https://gitlab.com').replace(/\/+$/, '');

/** The REST base of a GitLab web URL (gitlab.com when none). */
export function gitlabApiBase(url: string | null | undefined): string {
  return `${webBase(url)}/api/v4`;
}

export class GitLabIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'gitlab';
  /** The spec's kinds for GitLab (git hosting, its container registry, its issues). */
  readonly kinds: readonly IntegrationKind[] = ['git', 'registry', 'tracker'];
  readonly authMethods = ['token'] as const;
  readonly capabilities = { dryRun: true };
  /** gitlab.com is the default; a URL is only needed for a self-managed GitLab. */
  readonly needsUrl = false;
  readonly presets: readonly IntegrationPreset[] = [GITLAB_PRESET];
  /** The registry settings (VM-837) beside `owner`; others pass through. */
  readonly settingsSchema = z
    .object({
      owner: z.string().max(255).optional(),
      registry_url: z
        .url()
        .refine((u) => /^https?:\/\//.test(u), 'an http(s) URL')
        .optional(),
      registry_namespace: z.string().max(255).optional(),
      pull_username: z.string().max(255).optional(),
    })
    .passthrough();
  readonly facets = {
    git: (cfg: IntegrationConfig): GitProvider =>
      new GitLabProvider({
        url: cfg.url || 'https://gitlab.com',
        ...(ownerOf(cfg) ? { owner: ownerOf(cfg)! } : {}),
        // Read on every call: a vault-backed config sees rotations.
        token: () => cfg.auth.secret ?? undefined,
        cloneFromUrl: () => clonesFromUrl(cfg),
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
        ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
      }),
    /** Its container registry (VM-837): images in the projects of the owner group, catalog over the REST API. */
    registry: (cfg: IntegrationConfig): RegistryFacet => gitlabRegistryFacet(cfg, this.registryCatalog(cfg.url)),
  };
  /** Catalogs per GitLab API base (their repository-id caches live as long as the adapter). */
  private readonly catalogs = new Map<string, RegistryCatalog>();

  private registryCatalog(url: string | null): RegistryCatalog {
    const api = gitlabApiBase(url);
    let c = this.catalogs.get(api);
    if (!c) {
      c = gitlabRegistryCatalog({
        api,
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
        ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
      });
      this.catalogs.set(api, c);
    }
    return c;
  }

  /**
   * Per-run tokens (task VM-1206, SPEC §17.44.6 "Exception"): a project access token on the run project's first repo
   * here (one GitLab project per token; the workspace repo comes first), `read_api` at Reporter, `api` at Developer
   * with writes, named `vibem-run-<run id>`. GitLab expires tokens by day, so the expiry is the day after the wanted
   * lifetime ends; the run's end revokes it earlier.
   */
  readonly runTokens: RunTokenMinter = {
    mint: async (cfg, req) => {
      const repo = req.repos[0];
      if (!repo) throw new Error('the run has no repo on this GitLab integration: nothing to scope a token to');
      const git = this.facets.git(cfg) as GitLabProvider;
      const end = new Date(Date.now() + req.ttl_s * 1000);
      const day = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() + 1));
      const minted = await git.mintProjectToken(repo, {
        tokenName: `vibem-run-${req.run_id.toLowerCase()}`,
        scopes: req.write ? ['api'] : ['read_api'],
        accessLevel: req.write ? 30 : 20,
        expiresAt: day.toISOString().slice(0, 10),
      });
      return { token: minted.token, ref: minted.ref, expires_at: minted.expiresAt };
    },
    revoke: async (cfg, ref) => {
      await (this.facets.git(cfg) as GitLabProvider).revokeProjectToken(ref);
    },
  };

  constructor(private readonly opts: GitLabAdapterOptions = {}) {}

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  /** `root`: a public page below the web URL, asked without the token. */
  private async call(cfg: IntegrationConfig, path: string, root = false): Promise<Answer> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (cfg.auth.secret && !root) headers['private-token'] = cfg.auth.secret;
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${root ? webBase(cfg.url) : gitlabApiBase(cfg.url)}${path}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      return { error: `GitLab is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const raw =
      body && typeof body === 'object'
        ? ((body as { message?: unknown; error?: unknown }).message ?? (body as { error?: unknown }).error)
        : undefined;
    const message = typeof raw === 'string' ? raw.slice(0, 200) : '';
    return { status: res.status, message, body };
  }

  /** `/user`: who the token is (a bot user for group/project tokens); `revoked` on 401. */
  private async whoami(
    cfg: IntegrationConfig,
  ): Promise<{ login: string; bot: boolean } | { error: string; reachable: boolean; revoked: boolean }> {
    if (!cfg.auth.secret) return { error: 'no GitLab token set', reachable: true, revoked: false };
    const a = await this.call(cfg, '/user');
    if ('error' in a) return { error: a.error, reachable: false, revoked: false };
    if (a.status === 401) {
      return { error: 'GitLab rejected the token (401): revoked, expired or wrong', reachable: true, revoked: true };
    }
    if (a.status === 403) {
      return {
        error: `GitLab refused /user (403)${a.message ? `: ${a.message}` : ''}: the token needs read_user, read_api or api`,
        reachable: true,
        revoked: false,
      };
    }
    const b = a.body as { username?: unknown; bot?: unknown } | undefined;
    if (a.status !== 200 || typeof b?.username !== 'string') {
      return {
        error: `GitLab answered ${a.status} for /user (is the URL a GitLab server?)`,
        reachable: true,
        revoked: false,
      };
    }
    return { login: b.username, bot: b.bot === true };
  }

  /** The token's own scopes; null when GitLab does not say (older than 15.5, or refused). */
  private async scopes(cfg: IntegrationConfig): Promise<string[] | null> {
    const a = await this.call(cfg, '/personal_access_tokens/self');
    if ('error' in a || a.status !== 200) return null;
    const s = (a.body as { scopes?: unknown } | undefined)?.scopes;
    return Array.isArray(s) ? s.filter((x): x is string => typeof x === 'string') : null;
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const me = await this.whoami(cfg);
    if ('error' in me) throw new Error(me.error);
    return this.capabilitiesOf(cfg, await this.scopes(cfg));
  }

  private capabilitiesOf(cfg: IntegrationConfig, scopes: string[] | null): IntegrationCapability[] {
    const unknown = 'GitLab did not name the token scopes (GitLab older than 15.5?): checked on use';
    const need = (name: string, any: string[], missing: string): IntegrationCapability => {
      if (scopes === null) return { name, ok: true, missing_scopes: [], detail: unknown };
      return any.some((s) => scopes.includes(s))
        ? { name, ok: true, missing_scopes: [], detail: null }
        : { name, ok: false, missing_scopes: [missing], detail: null };
    };
    const never = (name: string, detail: string): IntegrationCapability => ({
      name,
      ok: false,
      missing_scopes: [],
      detail,
    });
    const read = ['api', 'read_api'];
    const out: IntegrationCapability[] = [];
    if (this.has(cfg, 'git')) {
      out.push(
        need('repos.read', read, 'read_api'),
        need('repos.create', ['api'], 'api'),
        need('repos.delete', ['api'], 'api'),
        need('push', ['api', 'write_repository'], 'write_repository'),
        never(
          'scoped_tokens',
          'nodes clone and push with this token (per-run project tokens are only minted for MCP servers in runs)',
        ),
        need('branch_protection', ['api'], 'api'),
        need('merge', ['api'], 'api'),
        need('pull_requests', ['api'], 'api'),
        need('webhooks', ['api'], 'api'),
        need('push_events', ['api'], 'api'),
        need('deploy_keys', ['api'], 'api'),
        never('machine_account', 'GitLab has no machine accounts for an access token'),
      );
    }
    if (this.has(cfg, 'tracker')) {
      out.push(
        need('issues.read', read, 'read_api'),
        need('issues.write', ['api'], 'api'),
        need('comments', ['api'], 'api'),
        need('labels', ['api'], 'api'),
      );
      if (!out.some((c) => c.name === 'webhooks')) out.push(need('webhooks', ['api'], 'api'));
    }
    if (this.has(cfg, 'registry')) {
      out.push(
        need('registry.pull', ['read_registry', 'write_registry'], 'read_registry'),
        need('registry.push', ['write_registry'], 'write_registry'),
        need('registry.delete', ['api'], 'api'),
        need('registry.catalog', read, 'read_api'),
      );
    }
    return out;
  }

  private has(cfg: IntegrationConfig, kind: IntegrationKind): boolean {
    return cfg.kinds.length === 0 || cfg.kinds.includes(kind);
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, reachable: me.reachable, capabilities: [], error: me.error };
    const v = await this.call(cfg, '/version');
    const raw = !('error' in v) && v.status === 200 ? (v.body as { version?: unknown } | undefined)?.version : null;
    const version = typeof raw === 'string' ? raw : null;
    const owner = ownerOf(cfg);
    if (owner && owner.toLowerCase() !== me.login.toLowerCase()) {
      const ns = await this.call(cfg, `/namespaces/${encodeURIComponent(owner)}`);
      if ('error' in ns) return { ok: false, reachable: false, version, capabilities: [], error: ns.error };
      if (ns.status === 404) {
        return {
          ok: false,
          reachable: true,
          version,
          identity: me.login,
          capabilities: [],
          error: `GitLab namespace "${owner}" does not exist or the token cannot see it`,
        };
      }
    }
    const clone = await this.cloneProblem(cfg);
    return {
      ok: true,
      reachable: true,
      version,
      identity: me.bot ? `${me.login} (group or project token)` : me.login,
      capabilities: this.capabilitiesOf(cfg, await this.scopes(cfg)),
      error: null,
      ...(clone ? { warnings: [clone] } : {}),
    };
  }

  /**
   * Whether the clone address GitLab advertises (`external_url`) is out of the master's reach (VM-3176): read from one
   * of its projects, without any from the issuer of its public OpenID configuration.
   */
  private async cloneProblem(cfg: IntegrationConfig): Promise<string | null> {
    if (!this.has(cfg, 'git') || clonesFromUrl(cfg) || webBase(cfg.url) === GITLAB_PRESET.url) return null;
    const projects = await this.call(cfg, '/projects?membership=true&simple=true&per_page=1');
    let advertised: unknown;
    if (!('error' in projects) && projects.status === 200 && Array.isArray(projects.body)) {
      advertised = (projects.body[0] as { http_url_to_repo?: unknown } | undefined)?.http_url_to_repo;
    }
    if (typeof advertised !== 'string') {
      const openid = await this.call(cfg, '/.well-known/openid-configuration', true);
      if (!('error' in openid)) advertised = (openid.body as { issuer?: unknown } | null | undefined)?.issuer;
    }
    return cloneHostProblem({
      provider: this.name,
      advertised: typeof advertised === 'string' ? advertised : null,
      known: cfg.url,
      probe: this.opts.probe ?? probeService(CLONE_HOST_TIMEOUT_MS),
    });
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, error: me.error, revoked: me.revoked };
    return { ok: true, error: null };
  }
}

function ownerOf(cfg: IntegrationConfig): string | undefined {
  const o = cfg.settings.owner;
  return typeof o === 'string' && o.trim() ? o.trim().replace(/^\/+|\/+$/g, '') : undefined;
}
