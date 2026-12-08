/**
 * Docker Hub on the integration core (SPEC §17.44.2, task VM-836): the `dockerhub` registry adapter. Login = the
 * Docker ID (`auth.username`) and a personal access token (or an organisation access token with its organisation
 * name) as the secret; setting `namespace` = the user or organisation the images live under (default: the username).
 *
 * Test and detect: the Hub API's token endpoint (`POST hub.docker.com/v2/auth/token`, 401 = a rejected login) and the
 * registry's token service (`auth.docker.io/token?scope=repository:<ns>/vibem-probe:pull,push`), whose token names the
 * actions it grants (`access[].actions`): pull and push without changing anything. Delete needs a token with the
 * delete permission, which only a delete shows: reported unknown until a cleanup tries.
 *
 * The facet's catalog: repositories and tags from the Hub API (`/v2/namespaces/<ns>/repositories[/<name>/tags]`),
 * manifests from the registry (`registry-1.docker.io`), and delete = the Hub API deletes the version's tags (Docker
 * Hub has no manifest delete; an untagged manifest is garbage-collected by Hub).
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
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fetchFailure, type FetchLike } from '../git/fetch.js';
import { CatalogError, httpRegistryCatalog, type CatalogTarget, type RegistryCatalog } from './catalog.js';
import { credentialFacet } from './facet.js';

const TIMEOUT_MS = 10_000;
const PAGE = 100;
export const DOCKERHUB_API = 'https://hub.docker.com';
export const DOCKERHUB_REGISTRY = 'https://registry-1.docker.io';
export const DOCKERHUB_AUTH = 'https://auth.docker.io';
const PROBE = 'vibem-probe';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The namespace of a config's images: `settings.namespace`, else the Docker ID. */
export function dockerhubNamespace(cfg: Pick<IntegrationConfig, 'settings' | 'auth'>): string | null {
  return (str(cfg.settings.namespace) ?? str(cfg.auth.username))?.toLowerCase() ?? null;
}

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

/** A Hub API bearer token for a login (`POST /v2/auth/token`), or why not. */
async function hubToken(
  fetchFn: FetchLike,
  timeoutMs: number,
  username: string,
  secret: string,
): Promise<{ token: string } | { error: string; reachable: boolean; revoked: boolean }> {
  let res: Response;
  try {
    res = await fetchFn(`${DOCKERHUB_API}/v2/auth/token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: username, secret }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { error: `Docker Hub is unreachable (${fetchFailure(err, timeoutMs)})`, reachable: false, revoked: false };
  }
  const body = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
  if (res.status === 401 || res.status === 403) {
    return {
      error: `Docker Hub rejected the login (${res.status}): revoked, expired or wrong`,
      reachable: true,
      revoked: true,
    };
  }
  if (res.status !== 200 || typeof body?.access_token !== 'string') {
    return { error: `Docker Hub answered ${res.status} for its token endpoint`, reachable: true, revoked: false };
  }
  return { token: body.access_token };
}

/** Docker Hub's catalog: the Hub API for repositories, tags and deletes, the registry for manifests. */
export function dockerhubCatalog(opts: { fetch?: FetchLike; timeoutMs?: number } = {}): RegistryCatalog {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const fetchFn: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const registry = httpRegistryCatalog({ fetch: fetchFn, timeoutMs });
  /** Hub API tokens per login (hash), with their expiry. */
  const tokens = new Map<string, { token: string; until: number }>();

  const bearer = async (t: CatalogTarget): Promise<string> => {
    if (!t.username || !t.password)
      throw new CatalogError('unauthorized', 'Docker Hub needs a username and an access token');
    const key = createHash('sha256').update(`${t.username}\0${t.password}`).digest('hex');
    const hit = tokens.get(key);
    if (hit && hit.until > Date.now()) return hit.token;
    const r = await hubToken(fetchFn, timeoutMs, t.username, t.password);
    if ('error' in r) throw new CatalogError(r.reachable ? 'unauthorized' : 'unreachable', r.error);
    tokens.set(key, { token: r.token, until: Date.now() + 4 * 60_000 });
    return r.token;
  };
  const call = async (t: CatalogTarget, method: string, path: string): Promise<Response> => {
    const token = await bearer(t);
    let res: Response;
    try {
      res = await fetchFn(`${DOCKERHUB_API}${path}`, {
        method,
        headers: { accept: 'application/json', authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new CatalogError('unreachable', `Docker Hub is not reachable (${fetchFailure(err, timeoutMs)})`);
    }
    if (res.status === 401) {
      await res.body?.cancel();
      throw new CatalogError('unauthorized', `Docker Hub refused ${method} ${path.split('?')[0]} (401)`);
    }
    return res;
  };
  const fail = async (res: Response, what: string): Promise<never> => {
    await res.body?.cancel();
    if (res.status === 403)
      throw new CatalogError('unauthorized', `${what}: the token may not (Docker Hub answered 403)`);
    throw new CatalogError('failed', `${what}: Docker Hub answered ${res.status}`);
  };
  const split = (name: string) => {
    const i = name.indexOf('/');
    return { ns: encodeURIComponent(name.slice(0, i)), repo: encodeURIComponent(name.slice(i + 1)) };
  };
  type Tag = { name?: unknown; digest?: unknown; images?: { digest?: unknown }[] | null };
  const allTags = async (t: CatalogTarget, name: string): Promise<Tag[] | null> => {
    const { ns, repo } = split(name);
    const out: Tag[] = [];
    for (let page = 1; page <= 50; page++) {
      const res = await call(t, 'GET', `/v2/namespaces/${ns}/repositories/${repo}/tags?page_size=${PAGE}&page=${page}`);
      if (res.status === 404) {
        await res.body?.cancel();
        return page === 1 ? null : out;
      }
      if (!res.ok) await fail(res, `listing the tags of ${name}`);
      const body = (await res.json().catch(() => ({}))) as { results?: Tag[]; next?: unknown };
      out.push(...(body.results ?? []));
      if (!body.next) break;
    }
    return out;
  };

  return {
    async repositories(t, prefix) {
      const ns = prefix.split('/')[0] ?? '';
      if (!ns) return [];
      const out: string[] = [];
      for (let page = 1; page <= 50; page++) {
        const res = await call(
          t,
          'GET',
          `/v2/namespaces/${encodeURIComponent(ns)}/repositories?page_size=${PAGE}&page=${page}`,
        );
        if (res.status === 404) {
          await res.body?.cancel();
          return [];
        }
        if (!res.ok) await fail(res, `listing the repositories of ${ns}`);
        const body = (await res.json().catch(() => ({}))) as { results?: { name?: unknown }[]; next?: unknown };
        for (const r of body.results ?? []) {
          const full = typeof r.name === 'string' ? `${ns}/${r.name}` : null;
          if (full && full.startsWith(prefix)) out.push(full);
        }
        if (!body.next) break;
      }
      return out;
    },

    async tags(t, name) {
      return ((await allTags(t, name)) ?? []).map((x) => x.name).filter((x): x is string => typeof x === 'string');
    },

    manifest(t, name, tag) {
      return registry.manifest({ ...t, origin: DOCKERHUB_REGISTRY }, name, tag);
    },

    async remove(t, name, digest) {
      const tags = (await allTags(t, name)) ?? [];
      const hit = tags.filter((x) => x.digest === digest || (x.images ?? []).some((i) => i.digest === digest));
      const { ns, repo } = split(name);
      for (const tag of hit) {
        if (typeof tag.name !== 'string') continue;
        const res = await call(
          t,
          'DELETE',
          `/v2/namespaces/${ns}/repositories/${repo}/tags/${encodeURIComponent(tag.name)}`,
        );
        await res.body?.cancel();
        if (res.status === 204 || res.status === 200 || res.status === 404) continue;
        if (res.status === 403) {
          throw new CatalogError(
            'unsupported',
            'the Docker Hub token may not delete tags (needs an access token with the delete permission)',
          );
        }
        throw new CatalogError('failed', `deleting ${name}:${tag.name}: Docker Hub answered ${res.status}`);
      }
    },
  };
}

export interface DockerhubAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

export class DockerhubRegistryAdapter implements IntegrationAdapter {
  readonly name = 'dockerhub';
  readonly kinds: readonly IntegrationKind[] = ['registry'];
  readonly authMethods = ['basic', 'token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = false;
  readonly settingsSchema = z.object({ namespace: z.string().max(255).optional() }).passthrough();
  readonly facets = {
    registry: (cfg: IntegrationConfig): RegistryFacet =>
      credentialFacet(
        { ...cfg, url: DOCKERHUB_REGISTRY },
        {
          catalog: this.catalog,
          namespace: dockerhubNamespace(cfg),
          username: () => cfg.auth.username,
          secret: () => cfg.auth.secret,
        },
        // Images are named docker.io/<ns>/<name>; the API lives at registry-1.docker.io.
        'docker.io',
      ),
  };
  private readonly catalog: RegistryCatalog;

  constructor(private readonly opts: DockerhubAdapterOptions = {}) {
    this.catalog = dockerhubCatalog(opts);
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private get fetchFn(): FetchLike {
    return this.opts.fetch ?? ((url, init) => fetch(url, init));
  }

  /** The actions the registry's token service grants on a probe repository (no write happens). */
  private async granted(cfg: IntegrationConfig, ns: string): Promise<Set<string> | { error: string }> {
    const scope = encodeURIComponent(`repository:${ns}/${PROBE}:pull,push`);
    let res: Response;
    try {
      res = await this.fetchFn(`${DOCKERHUB_AUTH}/token?service=registry.docker.io&scope=${scope}`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: basic(cfg.auth.username ?? '', cfg.auth.secret ?? '') },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      return { error: `Docker Hub's token service is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
    const body = (await res.json().catch(() => null)) as { token?: unknown; access_token?: unknown } | null;
    const jwt =
      typeof body?.token === 'string' ? body.token : typeof body?.access_token === 'string' ? body.access_token : null;
    if (res.status !== 200 || !jwt) return { error: `Docker Hub's token service answered ${res.status}` };
    try {
      const payload = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString()) as {
        access?: { type?: unknown; name?: unknown; actions?: unknown }[];
      };
      const out = new Set<string>();
      for (const a of payload.access ?? []) {
        if (a.type === 'repository' && Array.isArray(a.actions)) for (const x of a.actions) out.add(String(x));
      }
      return out;
    } catch {
      return { error: "Docker Hub's registry token could not be read" };
    }
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const user = str(cfg.auth.username);
    if (!user || !cfg.auth.secret) {
      return {
        ok: false,
        reachable: true,
        capabilities: [],
        error: 'Docker Hub needs the Docker ID and an access token',
      };
    }
    const login = await hubToken(this.fetchFn, this.timeoutMs, user, cfg.auth.secret);
    if ('error' in login) return { ok: false, reachable: login.reachable, capabilities: [], error: login.error };
    const ns = dockerhubNamespace(cfg)!;
    const actions = await this.granted(cfg, ns);
    const listed = await this.list(login.token, ns);
    const detail = 'error' in actions ? actions.error : null;
    const has = (a: string) => !('error' in actions) && actions.has(a);
    const cap = (name: string, ok: boolean, missing: string[], why: string | null): IntegrationCapability =>
      ok ? { name, ok, missing_scopes: [], detail: null } : { name, ok, missing_scopes: missing, detail: why };
    return {
      ok: true,
      reachable: true,
      version: null,
      identity: user,
      capabilities: [
        cap('registry.pull', has('pull'), ['pull'], detail ?? `the token may not pull from ${ns}`),
        cap('registry.push', has('push'), ['push'], detail ?? `the token may not push to ${ns} (a read-only token?)`),
        {
          name: 'registry.delete',
          ok: false,
          missing_scopes: [],
          detail: 'not detectable without deleting a tag (a cleanup reports it; needs the delete permission)',
        },
        cap('registry.catalog', listed, [], `the token cannot list the repositories of ${ns}`),
      ],
    };
  }

  private async list(token: string, ns: string): Promise<boolean> {
    try {
      const res = await this.fetchFn(
        `${DOCKERHUB_API}/v2/namespaces/${encodeURIComponent(ns)}/repositories?page_size=1`,
        {
          method: 'GET',
          headers: { accept: 'application/json', authorization: `Bearer ${token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
      await res.body?.cancel();
      return res.status === 200;
    } catch {
      return false;
    }
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.test(cfg);
    if (!r.reachable) throw new Error(r.error ?? 'unreachable');
    return r.capabilities;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const user = str(cfg.auth.username);
    if (!user || !cfg.auth.secret) return { ok: false, error: 'Docker Hub needs the Docker ID and an access token' };
    const r = await hubToken(this.fetchFn, this.timeoutMs, user, cfg.auth.secret);
    if ('error' in r) return { ok: false, error: r.error, ...(r.revoked ? { revoked: true } : {}) };
    return { ok: true };
  }
}
