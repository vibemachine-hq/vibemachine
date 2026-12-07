/**
 * Fake GHCR and Docker Hub for the `ghcr` and `dockerhub` adapter tests (task VM-836): the API calls the adapters make
 * and the registry at `/v2/`, over the real built-in registry ({@link startRegistryBackend}). Shapes follow the
 * providers' documented answers (GitHub REST `2022-11-28`: `/user` with `X-OAuth-Scopes`, packages and package
 * versions; Docker Hub: `POST /v2/auth/token`, namespaced repositories and tags, auth.docker.io tokens whose JWT
 * names the granted actions). The live suites (`VIBEM_IT_GHCR_*`, `VIBEM_IT_DOCKERHUB_*`) check them against the real
 * services with the owner's test accounts.
 */
import type { FetchLike } from '../src/git/fetch.js';
import type { RegistryAction } from '../src/registry/builtin/auth.js';
import { startRegistryBackend, type RegistryBackend } from './fake-registry-backend.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const challenge = (realm: string) =>
  new Response('{"errors":[{"code":"UNAUTHORIZED"}]}', {
    status: 401,
    headers: { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'application/json' },
  });

const refused = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));

function basicOf(init: RequestInit): { user: string; pass: string } | null {
  const m = /^Basic (.+)$/.exec(new Headers(init.headers).get('authorization') ?? '');
  if (!m) return null;
  const [user, ...rest] = Buffer.from(m[1]!, 'base64').toString().split(':');
  return { user: user ?? '', pass: rest.join(':') };
}

const bearerOf = (init: RequestInit) => /^Bearer (.+)$/.exec(new Headers(init.headers).get('authorization') ?? '')?.[1];

export interface FakeService {
  fetch: FetchLike;
  seen: string[];
  close(): Promise<void>;
}

// ── GHCR ────────────────────────────────────────────────────────────────────

export interface FakeGithubToken {
  login: string;
  /** Classic scopes; null = a fine-grained token (no `X-OAuth-Scopes`). */
  scopes: readonly string[] | null;
}

export async function startFakeGhcr(opts: {
  tokens: Record<string, FakeGithubToken>;
  /** Owners that are organisations (others are users). */
  orgs?: readonly string[];
}): Promise<FakeService> {
  const backend = await startRegistryBackend();
  const seen: string[] = [];
  const ids = new Map<string, number>();
  const idOf = (digest: string) => {
    if (!ids.has(digest)) ids.set(digest, 1000 + ids.size);
    return ids.get(digest)!;
  };
  const can = (t: FakeGithubToken, what: 'read' | 'write' | 'delete') => {
    const s = new Set(t.scopes ?? []);
    if (what === 'read') return s.has('read:packages') || s.has('write:packages');
    return s.has(`${what}:packages`);
  };
  const versions = async (name: string) => {
    const byDigest = new Map<string, string[]>();
    for (const tag of await backend.tags(name)) {
      const img = await backend.image(name, tag);
      if (img) byDigest.set(img.digest, [...(byDigest.get(img.digest) ?? []), tag]);
    }
    return [...byDigest].map(([digest, tags]) => ({
      id: idOf(digest),
      name: digest,
      created_at: '2026-12-07T00:00:00Z',
      metadata: { package_type: 'container', container: { tags } },
    }));
  };

  const api = async (method: string, u: URL, init: RequestInit): Promise<Response> => {
    const tok = opts.tokens[bearerOf(init) ?? ''];
    if (!tok) return json(401, { message: 'Bad credentials' });
    const p = u.pathname;
    if (p === '/user') {
      return json(200, { login: tok.login }, tok.scopes ? { 'x-oauth-scopes': tok.scopes.join(', ') } : {});
    }
    let m = /^\/users\/([^/]+)$/.exec(p);
    if (m) {
      const login = decodeURIComponent(m[1]!);
      return json(200, { login, type: opts.orgs?.includes(login) ? 'Organization' : 'User' });
    }
    m = /^\/(orgs|users)\/([^/]+)\/packages(?:\/container\/([^/]+)(?:\/versions(?:\/(\d+))?)?)?$/.exec(p);
    if (!m) return json(404, { message: 'Not Found' });
    const owner = decodeURIComponent(m[2]!);
    if ((m[1] === 'orgs') !== !!opts.orgs?.includes(owner)) return json(404, { message: 'Not Found' });
    if (!can(tok, 'read')) return json(403, { message: 'You need at least read:packages scope to list packages.' });
    if (!m[3]) {
      const names = (await backend.repositories(`${owner}/`)).map((r) => r.slice(owner.length + 1));
      const page = Number(u.searchParams.get('page') ?? 1);
      const per = Number(u.searchParams.get('per_page') ?? 30);
      return json(
        200,
        names.slice((page - 1) * per, page * per).map((name) => ({ name, package_type: 'container' })),
      );
    }
    const name = `${owner}/${decodeURIComponent(m[3])}`;
    const list = await versions(name);
    if (list.length === 0) return json(404, { message: 'Package not found.' });
    if (method === 'DELETE' && m[4]) {
      if (!can(tok, 'delete')) return json(403, { message: 'You need delete:packages scope.' });
      const v = list.find((x) => x.id === Number(m![4]));
      if (!v) return json(404, { message: 'Not Found' });
      await backend.reg(`${name}/manifests/${v.name}`, { method: 'DELETE' });
      return new Response(null, { status: 204 });
    }
    return json(200, list);
  };

  const registry = (u: URL, init: RequestInit): Promise<Response> => {
    const b = basicOf(init);
    const tok = b ? opts.tokens[b.pass] : undefined;
    if (!tok) return Promise.resolve(challenge('ghcr.io'));
    const actions: RegistryAction[] = [];
    if (can(tok, 'read')) actions.push('pull');
    if (can(tok, 'write')) actions.push('push');
    return backend.forward(u, init, actions);
  };

  return {
    seen,
    fetch: (url, init = {}) => {
      const u = new URL(url);
      const method = init.method ?? 'GET';
      seen.push(`${method} ${u.host}${u.pathname}${u.search}`);
      if (u.origin === 'https://api.github.com') return api(method, u, init);
      if (u.origin === 'https://ghcr.io' && u.pathname.startsWith('/v2/')) return registry(u, init);
      return refused();
    },
    close: () => backend.close(),
  };
}

// ── Docker Hub ──────────────────────────────────────────────────────────────

export interface FakeDockerhubAccount {
  secret: string;
  /** What the access token may do: Docker Hub's read-only, read & write, read, write & delete. */
  actions: readonly ('pull' | 'push' | 'delete')[];
}

export async function startFakeDockerhub(opts: {
  accounts: Record<string, FakeDockerhubAccount>;
}): Promise<FakeService> {
  const backend: RegistryBackend = await startRegistryBackend();
  const seen: string[] = [];
  const hubTokens = new Map<string, FakeDockerhubAccount>();
  const login = (user: string, pass: string) => {
    const a = opts.accounts[user];
    return a && a.secret === pass ? a : null;
  };

  const hub = async (method: string, u: URL, init: RequestInit): Promise<Response> => {
    if (u.pathname === '/v2/auth/token' && method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { identifier?: string; secret?: string };
      const a = login(body.identifier ?? '', body.secret ?? '');
      if (!a) return json(401, { message: 'incorrect username or password' });
      const token = `hub-token-${hubTokens.size + 1}`;
      hubTokens.set(token, a);
      return json(200, { access_token: token });
    }
    const a = hubTokens.get(bearerOf(init) ?? '');
    if (!a) return json(401, { message: 'authentication required' });
    const m = /^\/v2\/namespaces\/([^/]+)\/repositories(?:\/([^/]+)\/tags(?:\/([^/]+))?)?$/.exec(u.pathname);
    if (!m) return json(404, { message: 'not found' });
    const ns = decodeURIComponent(m[1]!);
    if (!m[2]) {
      const names = (await backend.repositories(`${ns}/`)).map((r) => r.slice(ns.length + 1));
      return json(200, { count: names.length, next: null, results: names.map((name) => ({ name, namespace: ns })) });
    }
    const name = `${ns}/${decodeURIComponent(m[2])}`;
    const tags = await backend.tags(name);
    if (tags.length === 0) return json(404, { message: 'object not found' });
    if (method === 'DELETE' && m[3]) {
      if (!a.actions.includes('delete')) return json(403, { message: 'insufficient scope' });
      const tag = decodeURIComponent(m[3]);
      if (!tags.includes(tag)) return json(404, { message: 'tag not found' });
      await backend.reg(`${name}/manifests/${tag}`, { method: 'DELETE' });
      return new Response(null, { status: 204 });
    }
    const results = [];
    for (const tag of tags) {
      const img = await backend.image(name, tag);
      if (img) results.push({ name: tag, digest: img.digest, full_size: img.size, images: [{ digest: img.digest }] });
    }
    return json(200, { count: results.length, next: null, results });
  };

  const auth = (u: URL, init: RequestInit): Response => {
    const b = basicOf(init);
    const a = b ? login(b.user, b.pass) : null;
    if (!a) return json(401, { details: 'incorrect username or password' });
    const [, name, wanted] = /^repository:([^:]+):(.+)$/.exec(u.searchParams.get('scope') ?? '') ?? [];
    const actions = (wanted ?? '').split(',').filter((x) => a.actions.includes(x as 'pull'));
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const jwt = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ access: [{ type: 'repository', name, actions }] })}.sig`;
    return json(200, { token: jwt, access_token: jwt });
  };

  const registry = (u: URL, init: RequestInit): Promise<Response> => {
    const b = basicOf(init);
    const a = b ? login(b.user, b.pass) : null;
    if (!a) return Promise.resolve(challenge('docker.io'));
    return backend.forward(
      u,
      init,
      a.actions.filter((x): x is RegistryAction => x !== 'delete'),
    );
  };

  return {
    seen,
    fetch: (url, init = {}) => {
      const u = new URL(url);
      const method = init.method ?? 'GET';
      seen.push(`${method} ${u.host}${u.pathname}${u.search}`);
      if (u.origin === 'https://hub.docker.com') return hub(method, u, init);
      if (u.origin === 'https://auth.docker.io') return Promise.resolve(auth(u, init));
      if (u.origin === 'https://registry-1.docker.io' && u.pathname.startsWith('/v2/')) return registry(u, init);
      return refused();
    },
    close: () => backend.close(),
  };
}
