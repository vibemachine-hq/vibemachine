/**
 * Registry catalog over the OCI distribution API (task VM-317, part of VM-209): the master lists a registry's
 * repositories (`GET /v2/_catalog`, paginated by `Link`), their tags (`GET /v2/<name>/tags/list`), each tag's manifest
 * (digest, compressed size) and its config blob (`created`), and deletes a manifest by digest
 * (`DELETE /v2/<name>/manifests/<digest>`). Registry-agnostic: the built-in registry (VM-292), Gitea and registry:2
 * speak it; a registry without DELETE (GHCR) answers `unsupported`. Auth like the tag lookup (VM-279): bearer-token
 * challenge or Basic, credentials only on the master and never in an error. Tests use a fake {@link RegistryCatalog}.
 */
import { createHash } from 'node:crypto';
import { manifestSize, parseChallenge } from './tags.js';

export interface CatalogTarget {
  /** `https://gitea.example.com` (scheme + host + port). */
  origin: string;
  username: string | null;
  password: string | null;
}

export interface ManifestInfo {
  digest: string;
  /** Config + layers of a single-arch manifest; for an index the sum of its manifests' sizes as listed. */
  size_bytes: number | null;
  /** The image config's `created` (ISO), for an index its first platform image's; null when unknown. */
  created: string | null;
  /** The digests an index (multi-arch, or any buildx push with provenance) points to; absent for a single image. */
  manifests?: string[];
}

/** One entry of an index. */
export interface IndexEntry {
  digest?: unknown;
  size?: unknown;
  platform?: { os?: unknown } | null;
  annotations?: Record<string, unknown> | null;
}

/** Whether an index entry is an image to run, not an attestation buildx added (provenance, SBOM). */
export function isPlatformImage(entry: IndexEntry): boolean {
  return entry.platform?.os !== 'unknown' && !entry.annotations?.['vnd.docker.reference.type'];
}

/** The first date `read` finds among the platform images of an index. */
export async function indexCreated(
  entries: readonly IndexEntry[],
  read: (digest: string) => Promise<string | null>,
): Promise<string | null> {
  for (const e of entries) {
    if (typeof e.digest !== 'string' || !isPlatformImage(e)) continue;
    const created = await read(e.digest);
    if (created) return created;
  }
  return null;
}

export interface RegistryCatalog {
  /** Repository names (`<namespace>/<name>`) starting with `prefix`. */
  repositories(target: CatalogTarget, prefix: string): Promise<string[]>;
  tags(target: CatalogTarget, name: string): Promise<string[]>;
  /** The tag's manifest, null when it is gone. */
  manifest(target: CatalogTarget, name: string, tag: string): Promise<ManifestInfo | null>;
  /** Deletes the manifest `digest` with every tag on it; throws `unsupported` when the registry cannot delete. */
  remove(target: CatalogTarget, name: string, digest: string): Promise<void>;
}

export class CatalogError extends Error {
  constructor(
    readonly reason: 'unauthorized' | 'unreachable' | 'unsupported' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'CatalogError';
  }
}

const ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(', ');

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The real catalog over HTTP(S); `timeoutMs` per request (default 15 s). */
export function httpRegistryCatalog(opts: { fetch?: Fetch; timeoutMs?: number } = {}): RegistryCatalog {
  const doFetch: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = opts.timeoutMs ?? 15_000;
  /** Auth headers per origin, scope and credential (one cleanup asks many times). */
  const tokens = new Map<string, string>();

  const send = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await doFetch(url, { ...init, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new CatalogError('unreachable', `${new URL(url).host} is not reachable: ${(err as Error).message}`);
    }
  };

  /** One request with the registry's auth flow (401 challenge → token or Basic → retry). */
  const call = async (
    t: CatalogTarget,
    method: string,
    path: string,
    scope: string,
    headers: Record<string, string> = {},
  ): Promise<Response> => {
    const url = `${t.origin}${path}`;
    // Per credential too (VM-834): integrations on one registry with different logins never share an auth header.
    const who = createHash('sha256')
      .update(`${t.username ?? ''}\0${t.password ?? ''}`)
      .digest('hex')
      .slice(0, 16);
    const key = `${t.origin} ${scope} ${who}`;
    const cached = tokens.get(key);
    let res = await send(url, { method, headers: { ...headers, ...(cached ? { authorization: cached } : {}) } });
    if (res.status !== 401) return res;
    const ch = parseChallenge(res.headers.get('www-authenticate'));
    await res.body?.cancel();
    const creds =
      t.username !== null && t.password !== null
        ? `Basic ${Buffer.from(`${t.username}:${t.password}`).toString('base64')}`
        : null;
    let auth: string;
    if (ch?.scheme === 'bearer' && ch.params.realm) {
      const tu = new URL(ch.params.realm);
      if (ch.params.service) tu.searchParams.set('service', ch.params.service);
      tu.searchParams.set('scope', ch.params.scope || scope);
      const tr = await send(tu.toString(), { headers: creds ? { authorization: creds } : {} });
      if (tr.status === 401 || tr.status === 403) {
        await tr.body?.cancel();
        throw new CatalogError('unauthorized', `the registry refused the credentials (token ${tr.status})`);
      }
      if (!tr.ok) {
        await tr.body?.cancel();
        throw new CatalogError('failed', `the registry token endpoint answered ${tr.status}`);
      }
      const j = (await tr.json().catch(() => ({}))) as { token?: string; access_token?: string };
      const token = j.token ?? j.access_token;
      if (!token) throw new CatalogError('failed', 'the registry token endpoint returned no token');
      auth = `Bearer ${token}`;
    } else if (ch?.scheme === 'basic' && creds) {
      auth = creds;
    } else {
      throw new CatalogError('unauthorized', 'the registry needs credentials (the secret of its integration)');
    }
    tokens.set(key, auth);
    res = await send(url, { method, headers: { ...headers, authorization: auth } });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new CatalogError('unauthorized', `the registry refused ${method} ${path.split('?')[0]} (${res.status})`);
    }
    return res;
  };

  /** `created` of an image config, null when it cannot be read. */
  const configCreated = async (t: CatalogTarget, name: string, config: string): Promise<string | null> => {
    const blob = await call(t, 'GET', `/v2/${name}/blobs/${config}`, `repository:${name}:pull`);
    if (!blob.ok) {
      await blob.body?.cancel();
      return null;
    }
    const c = (await blob.json().catch(() => null)) as { created?: unknown } | null;
    return typeof c?.created === 'string' && !Number.isNaN(Date.parse(c.created)) ? c.created : null;
  };

  /** `created` of an image in an index, by its digest. */
  const imageCreated = async (t: CatalogTarget, name: string, digest: string): Promise<string | null> => {
    const res = await call(t, 'GET', `/v2/${name}/manifests/${digest}`, `repository:${name}:pull`, { accept: ACCEPT });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const m = (await res.json().catch(() => null)) as { config?: { digest?: string } } | null;
    return m?.config?.digest ? configCreated(t, name, m.config.digest) : null;
  };

  const json = async <T>(res: Response, what: string): Promise<T> => {
    if (!res.ok) {
      await res.body?.cancel();
      throw new CatalogError(
        res.status === 404 ? 'unsupported' : 'failed',
        `${what}: the registry answered ${res.status}`,
      );
    }
    return (await res.json()) as T;
  };

  return {
    async repositories(t, prefix) {
      const out: string[] = [];
      let path: string | null = '/v2/_catalog?n=1000';
      for (let page = 0; path && page < 100; page++) {
        const res = await call(t, 'GET', path, 'registry:catalog:*');
        const next = /<([^>]+)>;\s*rel="?next"?/.exec(res.headers.get('link') ?? '')?.[1] ?? null;
        const body = await json<{ repositories?: string[] | null }>(res, 'listing repositories');
        out.push(...(body.repositories ?? []).filter((r) => r.startsWith(prefix)));
        path = next ? (next.startsWith('http') ? new URL(next).pathname + new URL(next).search : next) : null;
      }
      return out;
    },

    async tags(t, name) {
      const res = await call(t, 'GET', `/v2/${name}/tags/list`, `repository:${name}:pull`);
      if (res.status === 404) {
        await res.body?.cancel();
        return [];
      }
      return (await json<{ tags?: string[] | null }>(res, `listing tags of ${name}`)).tags ?? [];
    },

    async manifest(t, name, tag) {
      const res = await call(t, 'GET', `/v2/${name}/manifests/${encodeURIComponent(tag)}`, `repository:${name}:pull`, {
        accept: ACCEPT,
      });
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new CatalogError('failed', `${name}:${tag}: the registry answered ${res.status}`);
      }
      const text = await res.text();
      const digest =
        res.headers.get('docker-content-digest') ?? `sha256:${createHash('sha256').update(text).digest('hex')}`;
      type Manifest = { config?: { digest?: string }; manifests?: IndexEntry[] };
      const body = ((): Manifest | null => {
        try {
          return JSON.parse(text) as Manifest;
        } catch {
          return null;
        }
      })();
      let size = manifestSize(body);
      const entries = Array.isArray(body?.manifests) ? body.manifests : null;
      if (size === null && entries) {
        size = entries.reduce((s, m) => s + (typeof m.size === 'number' ? m.size : 0), 0);
      }
      if (entries) {
        return {
          digest,
          size_bytes: size,
          created: await indexCreated(entries, (d) => imageCreated(t, name, d)),
          manifests: entries.flatMap((e) => (typeof e.digest === 'string' ? [e.digest] : [])),
        };
      }
      const config = body?.config?.digest;
      return { digest, size_bytes: size, created: config ? await configCreated(t, name, config) : null };
    },

    async remove(t, name, digest) {
      const res = await call(t, 'DELETE', `/v2/${name}/manifests/${digest}`, `repository:${name}:*`);
      await res.body?.cancel();
      if (res.status === 202 || res.status === 200 || res.status === 404) return;
      if (res.status === 405 || res.status === 501) {
        throw new CatalogError('unsupported', `the registry does not allow deleting images (${res.status})`);
      }
      throw new CatalogError('failed', `deleting ${name}@${digest}: the registry answered ${res.status}`);
    },
  };
}
