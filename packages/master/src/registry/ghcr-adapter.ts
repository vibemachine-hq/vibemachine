/**
 * GitHub Container Registry on the integration core (SPEC §17.44.2, task VM-836): the `ghcr` registry adapter, and the
 * `registry` facet the `github` git adapter reuses (one GitHub integration serves git and GHCR).
 *
 * Login = a GitHub **classic** personal access token (fine-grained tokens cannot use GitHub Packages) as the password,
 * the token's login (or `auth.username`) as the user; setting `owner` = the user or organisation the images live under
 * (default: the token's user). Capabilities follow the token's scopes from `/user` (`X-OAuth-Scopes`):
 * `read:packages` → pull and catalog, `write:packages` → push (and pull), `delete:packages` → delete.
 *
 * ghcr.io has no `/v2/_catalog` and no manifest DELETE, so the facet lists packages and their versions through the
 * GitHub Packages API (`/orgs|users/<owner>/packages?package_type=container`, `…/packages/container/<name>/versions`;
 * a version's `name` is the manifest digest, `metadata.container.tags` its tags) and deletes a version there; the
 * manifest itself (size, the config's `created`) is read from ghcr.io's distribution API.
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
import { CatalogError, httpRegistryCatalog, type CatalogTarget, type RegistryCatalog } from './catalog.js';
import { credentialFacet } from './facet.js';

const TIMEOUT_MS = 10_000;
const PAGE = 100;
const UA = 'vibemachine';
export const GHCR_ORIGIN = 'https://ghcr.io';
export const GITHUB_API = 'https://api.github.com';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The owner of a config's images: `settings.owner`, else `settings.namespace`, else the login name. */
export function ghcrOwner(cfg: Pick<IntegrationConfig, 'settings' | 'auth'>): string | null {
  return (str(cfg.settings.owner) ?? str(cfg.settings.namespace) ?? str(cfg.auth.username))?.toLowerCase() ?? null;
}

interface Version {
  id: number;
  name: string;
  tags: string[];
}

/**
 * The catalog of GHCR: packages and versions through the GitHub API (`api`), manifests through ghcr.io (`registry`).
 * The owner kind (organisation or user) is looked up once per owner.
 */
export function ghcrCatalog(opts: { fetch?: FetchLike; timeoutMs?: number; api?: string } = {}): RegistryCatalog {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const api = opts.api ?? GITHUB_API;
  const registry = httpRegistryCatalog(opts.fetch ? { fetch: opts.fetch, timeoutMs } : { timeoutMs });
  const kinds = new Map<string, 'orgs' | 'users'>();

  const call = async (t: CatalogTarget, method: string, path: string): Promise<Response> => {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': UA,
    };
    if (t.password) headers.authorization = `Bearer ${t.password}`;
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(`${api}${path}`, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new CatalogError('unreachable', `GitHub is not reachable (${fetchFailure(err, timeoutMs)})`);
    }
    if (res.status === 401) {
      await res.body?.cancel();
      throw new CatalogError('unauthorized', 'GitHub refused the token (401): revoked, expired or wrong');
    }
    return res;
  };
  const fail = async (res: Response, what: string): Promise<never> => {
    await res.body?.cancel();
    if (res.status === 403) throw new CatalogError('unauthorized', `${what}: the token may not (GitHub answered 403)`);
    throw new CatalogError('failed', `${what}: GitHub answered ${res.status}`);
  };
  const ownerBase = async (t: CatalogTarget, owner: string): Promise<string> => {
    let kind = kinds.get(owner);
    if (!kind) {
      const res = await call(t, 'GET', `/users/${encodeURIComponent(owner)}`);
      if (!res.ok) await fail(res, `looking up ${owner}`);
      const body = (await res.json().catch(() => ({}))) as { type?: unknown };
      kind = body.type === 'Organization' ? 'orgs' : 'users';
      kinds.set(owner, kind);
    }
    return `/${kind}/${encodeURIComponent(owner)}/packages`;
  };
  /** `owner/a/b` → owner and the package name `a/b` (URL-encoded once in paths). */
  const split = (name: string) => {
    const i = name.indexOf('/');
    return { owner: name.slice(0, i), pkg: name.slice(i + 1) };
  };
  const versions = async (t: CatalogTarget, name: string): Promise<Version[] | null> => {
    const { owner, pkg } = split(name);
    const base = await ownerBase(t, owner);
    const out: Version[] = [];
    for (let page = 1; page <= 50; page++) {
      const res = await call(
        t,
        'GET',
        `${base}/container/${encodeURIComponent(pkg)}/versions?per_page=${PAGE}&page=${page}`,
      );
      if (res.status === 404) {
        await res.body?.cancel();
        return page === 1 ? null : out;
      }
      if (!res.ok) await fail(res, `listing the versions of ${name}`);
      const list =
        ((await res.json().catch(() => [])) as {
          id?: unknown;
          name?: unknown;
          metadata?: { container?: { tags?: unknown } };
        }[]) ?? [];
      for (const v of list) {
        if (typeof v.id !== 'number' || typeof v.name !== 'string') continue;
        const tags = Array.isArray(v.metadata?.container?.tags)
          ? (v.metadata.container.tags as unknown[]).filter((x): x is string => typeof x === 'string')
          : [];
        out.push({ id: v.id, name: v.name, tags });
      }
      if (list.length < PAGE) break;
    }
    return out;
  };

  return {
    async repositories(t, prefix) {
      const owner = prefix.split('/')[0] ?? '';
      if (!owner) return [];
      const base = await ownerBase(t, owner);
      const out: string[] = [];
      for (let page = 1; page <= 50; page++) {
        const res = await call(t, 'GET', `${base}?package_type=container&per_page=${PAGE}&page=${page}`);
        if (!res.ok) await fail(res, `listing the packages of ${owner}`);
        const list = ((await res.json().catch(() => [])) as { name?: unknown }[]) ?? [];
        for (const p of list) {
          const full = typeof p.name === 'string' ? `${owner}/${p.name}` : null;
          if (full && full.startsWith(prefix)) out.push(full);
        }
        if (list.length < PAGE) break;
      }
      return out;
    },

    async tags(t, name) {
      return ((await versions(t, name)) ?? []).flatMap((v) => v.tags);
    },

    manifest(t, name, tag) {
      return registry.manifest({ ...t, origin: GHCR_ORIGIN }, name, tag);
    },

    async remove(t, name, digest) {
      const v = (await versions(t, name))?.find((x) => x.name === digest);
      if (!v) return;
      const { owner, pkg } = split(name);
      const base = await ownerBase(t, owner);
      const res = await call(t, 'DELETE', `${base}/container/${encodeURIComponent(pkg)}/versions/${v.id}`);
      await res.body?.cancel();
      if (res.status === 204 || res.status === 200 || res.status === 404) return;
      if (res.status === 403) {
        throw new CatalogError(
          'unsupported',
          'the GitHub token may not delete package versions (needs delete:packages)',
        );
      }
      // GitHub refuses to delete the last version of a public package with more than 5000 downloads (400).
      throw new CatalogError('failed', `deleting ${name}@${digest}: GitHub answered ${res.status}`);
    },
  };
}

/** The GHCR registry facet of a config (the `ghcr` adapter's and the `github` adapter's). */
export function ghcrFacet(cfg: IntegrationConfig, catalog: RegistryCatalog): RegistryFacet {
  const owner = ghcrOwner(cfg);
  return credentialFacet(
    { ...cfg, url: GHCR_ORIGIN },
    {
      catalog,
      namespace: owner,
      // GHCR checks the token, not the name; Docker needs one.
      username: () => cfg.auth.username ?? owner,
      secret: () => cfg.auth.secret,
    },
  );
}

/** What `/user` says about a token: who, and its classic scopes (null = a fine-grained token: no header). */
type Who = { login: string; scopes: Set<string> | null } | { error: string; reachable: boolean; revoked: boolean };

export interface GhcrAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** Registry capabilities from classic token scopes (write implies read, as GitHub grants it). */
export function ghcrCapabilities(scopes: ReadonlySet<string>): IntegrationCapability[] {
  const write = scopes.has('write:packages');
  const read = write || scopes.has('read:packages');
  const del = scopes.has('delete:packages');
  const cap = (name: string, ok: boolean, missing: string): IntegrationCapability =>
    ok
      ? { name, ok: true, missing_scopes: [], detail: null }
      : { name, ok: false, missing_scopes: [missing], detail: `the token lacks ${missing}` };
  return [
    cap('registry.pull', read, 'read:packages'),
    cap('registry.push', write, 'write:packages'),
    cap('registry.delete', del, 'delete:packages'),
    cap('registry.catalog', read, 'read:packages'),
  ];
}

export class GhcrRegistryAdapter implements IntegrationAdapter {
  readonly name = 'ghcr';
  readonly kinds: readonly IntegrationKind[] = ['registry'];
  readonly authMethods = ['token', 'basic'] as const;
  readonly capabilities = { dryRun: true };
  /** ghcr.io only. */
  readonly needsUrl = false;
  readonly settingsSchema = z
    .object({ owner: z.string().max(100).optional(), namespace: z.string().max(100).optional() })
    .passthrough();
  readonly facets = {
    registry: (cfg: IntegrationConfig): RegistryFacet => ghcrFacet(cfg, this.catalog),
  };
  private readonly catalog: RegistryCatalog;

  constructor(private readonly opts: GhcrAdapterOptions = {}) {
    this.catalog = ghcrCatalog(opts);
  }

  private async whoami(cfg: IntegrationConfig): Promise<Who> {
    if (!cfg.auth.secret) return { error: 'no GitHub token set', reachable: true, revoked: false };
    const timeoutMs = this.opts.timeoutMs ?? TIMEOUT_MS;
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${GITHUB_API}/user`, {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': UA,
          authorization: `Bearer ${cfg.auth.secret}`,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return { error: `GitHub is unreachable (${fetchFailure(err, timeoutMs)})`, reachable: false, revoked: false };
    }
    const body = (await res.json().catch(() => null)) as { login?: unknown } | null;
    if (res.status === 401) {
      return { error: 'GitHub rejected the token (401): revoked, expired or wrong', reachable: true, revoked: true };
    }
    if (res.status !== 200 || typeof body?.login !== 'string') {
      return { error: `GitHub answered ${res.status} for /user`, reachable: true, revoked: false };
    }
    const header = res.headers.get('x-oauth-scopes');
    const scopes =
      header === null
        ? null
        : new Set(
            header
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          );
    return { login: body.login, scopes };
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, reachable: me.reachable, capabilities: [], error: me.error };
    if (me.scopes === null) {
      return {
        ok: false,
        reachable: true,
        identity: me.login,
        capabilities: [],
        error: 'GHCR needs a classic personal access token: fine-grained tokens cannot use GitHub Packages',
      };
    }
    return { ok: true, reachable: true, version: null, identity: me.login, capabilities: ghcrCapabilities(me.scopes) };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.test(cfg);
    if (!r.reachable) throw new Error(r.error ?? 'unreachable');
    return r.capabilities;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, error: me.error, ...(me.revoked ? { revoked: true } : {}) };
    return { ok: true };
  }
}
