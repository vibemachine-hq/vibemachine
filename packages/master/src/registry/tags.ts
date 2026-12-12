/**
 * Registry tag lookup (task VM-279): does `<repository>:<tag>` exist in an OCI registry, and with which digest and
 * size? The master asks the registry's distribution API itself (`GET /v2/<name>/manifests/<tag>`), with the token
 * auth flow most registries use (401 + `WWW-Authenticate: Bearer realm=…` → token → retry) or HTTP Basic. Credentials
 * stay on the master and never reach a result or an error message. Tests use a fake {@link RegistryTagLookup}.
 */
import { createHash } from 'node:crypto';

export interface TagLookupInput {
  /** `https://gitea.example.com` (scheme + host + port). */
  origin: string;
  /** `<namespace>/vibemachine`, lower case. */
  name: string;
  tag: string;
  username: string | null;
  password: string | null;
}

export interface TagInfo {
  digest: string | null;
  /** Config + layer sizes of a single-arch manifest; null for an index or when unknown. */
  size_bytes: number | null;
}

export interface RegistryTagLookup {
  /** The tag's manifest, null when the registry says it does not exist; throws {@link TagLookupError}. */
  manifest(input: TagLookupInput): Promise<TagInfo | null>;
}

export class TagLookupError extends Error {
  constructor(
    readonly reason: 'unauthorized' | 'unreachable' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'TagLookupError';
  }
}

export const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(', ');
const ACCEPT = MANIFEST_ACCEPT;

/** `Bearer realm="https://…/token",service="x",scope="y"` → scheme and parameters. */
export function parseChallenge(header: string | null): { scheme: string; params: Record<string, string> } | null {
  if (!header) return null;
  const m = /^\s*(\w+)\s*(.*)$/.exec(header);
  if (!m) return null;
  const params: Record<string, string> = {};
  for (const p of m[2]!.matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/g))
    params[p[1]!.toLowerCase()] = p[2] ?? p[3] ?? '';
  return { scheme: m[1]!.toLowerCase(), params };
}

/** Size of a single-arch manifest (config + layers), null for an index or a body without sizes. */
export function manifestSize(body: unknown): number | null {
  const b = body as { config?: { size?: unknown }; layers?: { size?: unknown }[] } | null;
  if (!b || !Array.isArray(b.layers)) return null;
  let total = typeof b.config?.size === 'number' ? b.config.size : 0;
  for (const l of b.layers) {
    if (typeof l.size !== 'number') return null;
    total += l.size;
  }
  return total;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A request to a registry with its auth flow; see {@link registryClient}. */
export interface RegistryRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** Repository name for the token scope, and the actions asked (`pull`, `pull,push`). */
  name: string;
  actions: string;
  username: string | null;
  password: string | null;
}

/**
 * Distribution API calls with the auth flow most registries use: unauthenticated first, then on 401 either the
 * `Bearer realm=…` token flow (scope `repository:<name>:<actions>`) or HTTP Basic. Network errors become
 * {@link TagLookupError} `unreachable`; refused credentials at the token endpoint `unauthorized`.
 */
export function registryClient(opts: { fetch?: Fetch; timeoutMs?: number } = {}) {
  const doFetch: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const call = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await doFetch(url, { ...init, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const host = new URL(url).host;
      throw new TagLookupError('unreachable', `${host} is not reachable: ${(err as Error).message}`);
    }
  };
  const basic = (u: string | null, p: string | null) =>
    u !== null && p !== null ? `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` : null;
  return async (req: RegistryRequest): Promise<Response> => {
    const init = (headers: Record<string, string>): RequestInit => ({
      method: req.method ?? 'GET',
      headers: { ...req.headers, ...headers },
      ...(req.body ? { body: req.body } : {}),
    });
    const creds = basic(req.username, req.password);
    const res = await call(req.url, init({}));
    if (res.status !== 401) return res;
    const ch = parseChallenge(res.headers.get('www-authenticate'));
    await res.body?.cancel();
    let auth: string;
    if (ch?.scheme === 'bearer' && ch.params.realm) {
      const t = new URL(ch.params.realm);
      if (ch.params.service) t.searchParams.set('service', ch.params.service);
      t.searchParams.set('scope', ch.params.scope || `repository:${req.name}:${req.actions}`);
      const tr = await call(t.toString(), { headers: creds ? { authorization: creds } : {} });
      if (tr.status === 401 || tr.status === 403) {
        await tr.body?.cancel();
        throw new TagLookupError('unauthorized', `the registry refused the credentials (token ${tr.status})`);
      }
      if (!tr.ok) {
        await tr.body?.cancel();
        throw new TagLookupError('failed', `the registry token endpoint answered ${tr.status}`);
      }
      const j = (await tr.json().catch(() => ({}))) as { token?: string; access_token?: string };
      const token = j.token ?? j.access_token;
      if (!token) throw new TagLookupError('failed', 'the registry token endpoint returned no token');
      auth = `Bearer ${token}`;
    } else if (ch?.scheme === 'basic' && creds) {
      auth = creds;
    } else {
      throw new TagLookupError('unauthorized', 'the registry needs credentials (the pull secret of its integration)');
    }
    return call(req.url, init({ authorization: auth }));
  };
}

/** The real lookup over HTTP(S); `timeoutMs` per request (default 10 s). */
export function httpTagLookup(opts: { fetch?: Fetch; timeoutMs?: number } = {}): RegistryTagLookup {
  const request = registryClient(opts);
  return {
    async manifest(input) {
      const res = await request({
        url: `${input.origin}/v2/${input.name}/manifests/${encodeURIComponent(input.tag)}`,
        headers: { accept: ACCEPT },
        name: input.name,
        actions: 'pull',
        username: input.username,
        password: input.password,
      });
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel();
        throw new TagLookupError('unauthorized', `the registry refused the lookup (${res.status})`);
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new TagLookupError('failed', `the registry answered ${res.status}`);
      }
      const text = await res.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        // not JSON: no size
      }
      const digest =
        res.headers.get('docker-content-digest') ?? `sha256:${createHash('sha256').update(text).digest('hex')}`;
      return { digest, size_bytes: manifestSize(body) };
    },
  };
}
