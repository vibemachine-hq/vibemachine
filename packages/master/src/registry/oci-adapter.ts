/**
 * Any OCI registry on the integration core (SPEC §17.44.2, task VM-834): the `oci` integration adapter — registry:2,
 * Zot, a cloud registry without an adapter of its own. An external `registry` setting whose host names no dedicated
 * provider migrates to it (§17.44.8). Auth `basic` (username + password or token), `token` (the same, the token as
 * password) or `none` (anonymous pulls); settings `namespace`; `auth.extra.pull_secret` = a read-only credential for
 * joining machines.
 *
 * Test and detect speak the distribution API's auth flow: `GET /v2/` with HTTP Basic, and on a Bearer challenge
 * (Harbor, GHCR, Docker Hub, Gitea packages) the token endpoint with the same Basic credentials. `registry.catalog`
 * is probed with `GET /v2/_catalog?n=1`. Pull is checked the way nodes pull (VM-2191): with the read-only pull token when
 * there is one, else anonymously — a registry that refuses anonymous pulls without a pull token fails `registry.pull`
 * with the `pull token` gap (health degraded). Push is checked by opening a blob upload in `<namespace>/vibem-push-probe`
 * and cancelling it at once (nothing is stored); an answer that tells nothing is reported as `not checked: …`. Delete
 * is reported as unknown (cleanup finds out and says so).
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationTestOutcome,
  RegistryFacet,
} from '@vibem/shared';
import { z } from 'zod';
import { fetchFailure, type FetchLike } from '../git/fetch.js';
import { httpRegistryCatalog, type RegistryCatalog } from './catalog.js';
import { ociRegistryFacet } from './facet.js';
import { parseChallenge } from './tags.js';

const TIMEOUT_MS = 10_000;

/** The repository the push check opens (and cancels) an upload in, under the namespace. */
export const PUSH_PROBE_REPO = 'vibem-push-probe';

/** The scope a registry without anonymous pulls and without a pull token lacks (VM-2191). */
export const PULL_TOKEN_SCOPE = 'pull token';

type Answer = { status: number; headers: Headers; auth?: string } | { error: string };

/** Who a request logs in as: the integration's login, the read-only pull token, or nobody (VM-2191). */
type As = 'login' | 'pull' | 'anonymous';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export interface OciAdapterOptions {
  /** Injected by tests (recorded fixtures) and the IT. */
  fetch?: FetchLike;
  /** The catalog behind the facet (default: over `fetch`). */
  catalog?: RegistryCatalog;
  timeoutMs?: number;
}

export class OciRegistryAdapter implements IntegrationAdapter {
  readonly name: string = 'oci';
  /** The product in messages. */
  protected readonly label: string = 'the registry';
  readonly kinds: readonly IntegrationKind[] = ['registry'];
  readonly authMethods = ['basic', 'token', 'none'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly settingsSchema = z.object({ namespace: z.string().max(255).optional() }).passthrough();
  readonly facets = {
    registry: (cfg: IntegrationConfig): RegistryFacet => ociRegistryFacet(cfg, this.catalog),
  };
  private readonly catalog: RegistryCatalog;

  constructor(protected readonly opts: OciAdapterOptions = {}) {
    this.catalog = opts.catalog ?? httpRegistryCatalog(opts.fetch ? { fetch: opts.fetch } : {});
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private async send(url: string, headers: Record<string, string>, method = 'GET'): Promise<Answer> {
    try {
      const res = await (this.opts.fetch ?? fetch)(url, {
        method,
        headers: { accept: 'application/json', ...headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await res.arrayBuffer(); // drain
      return { status: res.status, headers: res.headers };
    } catch (err) {
      return { error: `${this.label} is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
  }

  /** `Basic …` of the login (or of the pull token with `as` = `pull`), null without one. */
  private basic(cfg: IntegrationConfig, as: As = 'login'): string | null {
    if (as === 'anonymous') return null;
    if (as === 'pull') {
      const pull = str(cfg.auth.extra.pull_secret);
      return pull ? `Basic ${Buffer.from(`${cfg.auth.username ?? ''}:${pull}`).toString('base64')}` : null;
    }
    if (cfg.auth.method === 'none' || !cfg.auth.secret) return null;
    return `Basic ${Buffer.from(`${cfg.auth.username ?? ''}:${cfg.auth.secret}`).toString('base64')}`;
  }

  /**
   * `method` `path` as `as` (the login by default): Basic first; on a Bearer challenge a token for `scope` from the
   * realm, then the call again. A refused token request answers like the registry would (401/403). The answer carries
   * the authorization the last call used (a follow-up call on the same session reuses it).
   */
  private async get(
    cfg: IntegrationConfig,
    path: string,
    scope: string | null,
    opts: { method?: string; as?: As } = {},
  ): Promise<Answer> {
    const base = (cfg.url ?? '').replace(/\/+$/, '');
    const method = opts.method ?? 'GET';
    const basic = this.basic(cfg, opts.as);
    const first = await this.send(`${base}${path}`, basic ? { authorization: basic } : {}, method);
    if ('error' in first || first.status !== 401) return 'error' in first || !basic ? first : { ...first, auth: basic };
    const ch = parseChallenge(first.headers.get('www-authenticate'));
    if (ch?.scheme !== 'bearer' || !ch.params.realm) return first;
    let realm: URL;
    try {
      realm = new URL(ch.params.realm);
    } catch {
      return first;
    }
    if (ch.params.service) realm.searchParams.set('service', ch.params.service);
    if (scope) realm.searchParams.set('scope', scope);
    let token: string | undefined;
    try {
      const res = await (this.opts.fetch ?? fetch)(realm.toString(), {
        method: 'GET',
        headers: { accept: 'application/json', ...(basic ? { authorization: basic } : {}) },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 401 || res.status === 403) {
        await res.arrayBuffer();
        return { status: res.status, headers: res.headers };
      }
      const j = (await res.json().catch(() => ({}))) as { token?: unknown; access_token?: unknown };
      const t = typeof j.token === 'string' ? j.token : typeof j.access_token === 'string' ? j.access_token : '';
      if (!res.ok || !t) return { status: res.ok ? 502 : res.status, headers: res.headers };
      token = t;
    } catch (err) {
      return { error: `${this.label} token service is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
    const auth = `Bearer ${token}`;
    const again = await this.send(`${base}${path}`, { authorization: auth }, method);
    return 'error' in again ? again : { ...again, auth };
  }

  /**
   * `registry.pull` the way nodes and deploys pull (VM-2191): with the pull token when there is one, else anonymously.
   * Without a login the `/v2/` probe already was the anonymous pull.
   */
  private async pullCheck(cfg: IntegrationConfig, anonymous: boolean): Promise<IntegrationCapability> {
    const name = 'registry.pull';
    if (anonymous) return { name, ok: true, missing_scopes: [], detail: 'anonymous pulls work' };
    const withToken = str(cfg.auth.extra.pull_secret) !== null;
    const r = await this.get(cfg, '/v2/', null, { as: withToken ? 'pull' : 'anonymous' });
    if ('error' in r) {
      return {
        name,
        ok: true,
        missing_scopes: [],
        detail: `the login pulls; how nodes pull is not checked: ${r.error}`,
      };
    }
    if (r.status === 401 || r.status === 403) {
      return withToken
        ? {
            name,
            ok: false,
            missing_scopes: [PULL_TOKEN_SCOPE],
            detail: `the pull token was refused (${r.status}): nodes will not be able to pull`,
          }
        : {
            name,
            ok: false,
            missing_scopes: [PULL_TOKEN_SCOPE],
            detail: 'nodes will not be able to pull: add a pull token',
          };
    }
    if (r.status !== 200) {
      return {
        name,
        ok: true,
        missing_scopes: [],
        detail: `the login pulls; how nodes pull is not checked (${this.label} answered ${r.status})`,
      };
    }
    return {
      name,
      ok: true,
      missing_scopes: [],
      detail: withToken ? 'nodes pull with the pull token' : 'anonymous pulls work: nodes pull without a token',
    };
  }

  /** The repository the push check uses: `<namespace or login>/vibem-push-probe`, lower case as OCI names are. */
  private probeRepo(cfg: IntegrationConfig): string {
    const ns = (str(cfg.settings.namespace) ?? str(cfg.auth.username) ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9._/-]+/g, '-')
      .replace(/^[/._-]+|[/._-]+$/g, '');
    return ns ? `${ns}/${PUSH_PROBE_REPO}` : PUSH_PROBE_REPO;
  }

  /**
   * `registry.push` for real (VM-2191): open a blob upload session and cancel it (DELETE on its Location), so nothing
   * is stored. 202 = checked; 401/403 = the login may not push; anything else = not checked.
   */
  private async pushCheck(cfg: IntegrationConfig): Promise<IntegrationCapability> {
    const name = 'registry.push';
    const repo = this.probeRepo(cfg);
    const r = await this.get(cfg, `/v2/${repo}/blobs/uploads/`, `repository:${repo}:push,pull`, { method: 'POST' });
    if ('error' in r) return { name, ok: false, missing_scopes: [], detail: `not checked: ${r.error}` };
    if (r.status === 401 || r.status === 403) {
      return {
        name,
        ok: false,
        missing_scopes: ['push'],
        detail: `${this.label} refused an upload to ${repo} (${r.status})`,
      };
    }
    if (r.status !== 202) {
      return {
        name,
        ok: false,
        missing_scopes: [],
        detail: `not checked: ${this.label} answered ${r.status} to an upload to ${repo}`,
      };
    }
    const location = r.headers.get('location');
    if (location) {
      let url: string | null;
      try {
        url = new URL(location, `${(cfg.url ?? '').replace(/\/+$/, '')}/`).toString();
      } catch {
        url = null;
      }
      // Best effort: an upload session nobody finishes expires on the registry anyway.
      if (url) await this.send(url, r.auth ? { authorization: r.auth } : {}, 'DELETE');
    }
    return { name, ok: true, missing_scopes: [], detail: `checked: an upload to ${repo} was accepted (cancelled)` };
  }

  private async probe(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const base = await this.get(cfg, '/v2/', null);
    if ('error' in base) return { ok: false, reachable: false, capabilities: [], error: base.error };
    if (base.status === 401 || base.status === 403) {
      return {
        ok: false,
        reachable: true,
        capabilities: [],
        error: `${this.label} rejected the login (${base.status})`,
      };
    }
    if (base.status !== 200) {
      return {
        ok: false,
        reachable: true,
        capabilities: [],
        error: `${this.label} answered ${base.status} for /v2/ (is the URL an OCI registry?)`,
      };
    }
    const catalog = await this.get(cfg, '/v2/_catalog?n=1', 'registry:catalog:*');
    const catalogOk = !('error' in catalog) && catalog.status === 200;
    const anonymous = this.basic(cfg) === null;
    const caps: IntegrationCapability[] = [
      await this.pullCheck(cfg, anonymous),
      anonymous
        ? { name: 'registry.push', ok: false, missing_scopes: [], detail: 'no login: anonymous pulls only' }
        : await this.pushCheck(cfg),
      {
        name: 'registry.delete',
        ok: false,
        missing_scopes: [],
        detail: 'not detectable without deleting a manifest (a cleanup reports it)',
      },
      {
        name: 'registry.catalog',
        ok: catalogOk,
        missing_scopes: catalogOk ? [] : ['registry:catalog:*'],
        detail: catalogOk ? null : 'the catalog endpoint was refused',
      },
    ];
    return {
      ok: true,
      reachable: true,
      version: base.headers.get('docker-distribution-api-version'),
      identity: anonymous ? null : cfg.auth.username,
      capabilities: caps,
    };
  }

  test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    return this.probe(cfg);
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.probe(cfg);
    if (!r.reachable) throw new Error(r.error ?? 'unreachable');
    return r.capabilities;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const r = await this.get(cfg, '/v2/', null);
    if ('error' in r) return { ok: false, error: r.error };
    if (r.status === 401 || r.status === 403) {
      return { ok: false, error: `${this.label} rejected the login (${r.status})`, revoked: true };
    }
    return r.status === 200 ? { ok: true } : { ok: false, error: `${this.label} answered ${r.status}` };
  }
}
