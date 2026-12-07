/**
 * A fake Harbor for the `harbor` adapter's tests (task VM-835): the parts of the Harbor 2.x API the adapter uses
 * (`systeminfo`, projects by name, the permission API, repositories, artifacts with tags and `extra_attrs.created`,
 * artifact delete) and the distribution API at `/v2/`, both over the master's **real built-in registry** (VM-292) in
 * process — so pushes, digests, sizes and deletes are real. Logins are Harbor-style accounts (users or robot
 * accounts `robot$…`) with repository permissions in the one project plus `project`/`artifact` ones (VM-1181: like
 * Harbor, `/projects/<name>` needs project read — `/projects?name=` lists it to anyone with a permission there — and
 * the artifact calls check artifact read/list/delete); a wrong login is 401 like Harbor's, an action outside the
 * permissions 403. Not a Harbor: the live suite runs against a real one (`VIBEM_IT_HARBOR_*`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { FetchLike } from '../src/git/fetch.js';
import { RegistryTokens, type RegistryAction } from '../src/registry/builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN, inProcessFetch, registerBuiltinRegistry } from '../src/registry/builtin/http.js';
import { RegistryStore } from '../src/registry/builtin/store.js';
import { MANIFEST_ACCEPT } from '../src/registry/tags.js';

export type HarborAction = 'pull' | 'push' | 'delete' | 'list';

/** Permissions on other resources of the project, `resource:action` as Harbor's permission API lists them. */
export type HarborPermission = 'project:read' | 'artifact:read' | 'artifact:list' | 'artifact:delete';

export interface FakeHarborAccount {
  secret: string;
  /** Repository actions. */
  actions: readonly HarborAction[];
  /**
   * Default: project read, artifact read + list, and artifact delete with repository delete (what the kit's robots
   * carry). `[]` = a robot as Harbor's UI creates it with repository permissions only.
   */
  permissions?: readonly HarborPermission[];
}

const permissionsOf = (acc: FakeHarborAccount): readonly HarborPermission[] =>
  acc.permissions ?? [
    'project:read',
    'artifact:read',
    'artifact:list',
    ...(acc.actions.includes('delete') ? (['artifact:delete'] as const) : []),
  ];

export interface FakeHarbor {
  origin: string;
  fetch: FetchLike;
  /** Requests seen (method + path), for assertions. */
  seen: string[];
  close(): Promise<void>;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const unauthorized = () => json(401, { errors: [{ code: 'UNAUTHORIZED', message: 'unauthorized' }] });
const forbidden = () => json(403, { errors: [{ code: 'FORBIDDEN', message: 'forbidden' }] });

export async function startFakeHarbor(opts: {
  project: string;
  accounts: Record<string, FakeHarborAccount>;
  /** `metadata.retention_id` of the project (a tag retention policy), default none. */
  retentionId?: number;
  /** The permission API answers 403 (an older Harbor or a login it refuses there): the adapter falls back. */
  noPermissionApi?: boolean;
  origin?: string;
}): Promise<FakeHarbor> {
  const origin = opts.origin ?? 'https://harbor.example.com';
  const dir = mkdtempSync(join(tmpdir(), 'vibem-fake-harbor-'));
  const tokens = new RegistryTokens({ dir: join(dir, 'registry') });
  const app: FastifyInstance = Fastify();
  registerBuiltinRegistry(app, {
    store: new RegistryStore(join(dir, 'registry')),
    tokens,
    apiGrant: () => undefined,
    nodeImageRepo: () => `${opts.project}/vibemachine`,
  });
  await app.ready();
  const none = () => Promise.reject(new Error('no network'));
  const asMaster = inProcessFetch(
    () => app,
    () =>
      `Bearer ${tokens.mint({ sub: 'harbor', repos: ['*'], actions: ['pull', 'push', 'delete'], catalog: true, ttlMs: 60_000 })}`,
    none,
  );
  const reg = (path: string, init: RequestInit = {}) => asMaster(`${BUILTIN_REGISTRY_ORIGIN}/v2/${path}`, init);
  const seen: string[] = [];

  const who = (init: RequestInit): FakeHarborAccount | 'none' | 'bad' => {
    const h = new Headers(init.headers).get('authorization');
    if (!h) return 'none';
    const m = /^Basic (.+)$/.exec(h);
    if (!m) return 'bad';
    const [user, ...rest] = Buffer.from(m[1]!, 'base64').toString().split(':');
    const acc = opts.accounts[user ?? ''];
    return acc && acc.secret === rest.join(':') ? acc : 'bad';
  };

  type Artifact = { digest: string; size: number; tags: { name: string }[]; extra_attrs: { created?: string } };
  const artifact = async (name: string, ref: string): Promise<Artifact | null> => {
    const res = await reg(`${name}/manifests/${ref}`, { headers: { accept: MANIFEST_ACCEPT } });
    if (res.status !== 200) return null;
    const text = await res.text();
    const m = JSON.parse(text) as { config?: { digest: string; size: number }; layers?: { size: number }[] };
    let created: string | undefined;
    if (m.config) {
      const c = await reg(`${name}/blobs/${m.config.digest}`);
      created = ((await c.json()) as { created?: string }).created;
    }
    const size = text.length + (m.config?.size ?? 0) + (m.layers ?? []).reduce((s, l) => s + l.size, 0);
    return {
      digest: res.headers.get('docker-content-digest')!,
      size,
      tags: [],
      extra_attrs: created ? { created } : {},
    };
  };

  const projectBody = () => ({
    project_id: 3,
    name: opts.project,
    metadata: { public: 'false', ...(opts.retentionId ? { retention_id: String(opts.retentionId) } : {}) },
  });

  const api = async (method: string, u: URL, init: RequestInit): Promise<Response> => {
    const path = u.pathname.slice('/api/v2.0'.length);
    const acc = who(init);
    if (acc === 'bad') return unauthorized();
    if (path === '/systeminfo') return json(200, { harbor_version: 'v2.11.1-6b7ecba1', auth_mode: 'db_auth' });
    if (acc === 'none') return unauthorized();
    const can = (a: HarborAction) => acc.actions.includes(a);
    const may = (p: HarborPermission) => permissionsOf(acc).includes(p);
    const project = /^\/projects\/([^/]+)(\/.*)?$/.exec(path);
    if (path === '/users/current/permissions') {
      if (opts.noPermissionApi) return forbidden();
      if (u.searchParams.get('scope') !== '/project/3' || u.searchParams.get('relative') !== 'true')
        return json(200, []);
      return json(200, [
        ...acc.actions.map((action) => ({ resource: 'repository', action })),
        ...permissionsOf(acc).map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })),
      ]);
    }
    // The listing shows the project to any account with a permission in it (Harbor: a fuzzy name match).
    if (path === '/projects' && method === 'GET') {
      const q = u.searchParams.get('name') ?? '';
      const visible = acc.actions.length + permissionsOf(acc).length > 0 && opts.project.includes(q);
      return json(200, visible ? [projectBody()] : []);
    }
    if (!project) return json(404, { errors: [{ code: 'NOT_FOUND', message: 'not found' }] });
    if (decodeURIComponent(project[1]!) !== opts.project) return json(404, { errors: [{ code: 'NOT_FOUND' }] });
    const rest = project[2] ?? '';
    if (!rest && method === 'GET') return may('project:read') ? json(200, projectBody()) : forbidden();
    if (rest === '/repositories' && method === 'GET') {
      if (!can('list') && !can('pull')) return forbidden();
      const cat = (await (await reg('_catalog?n=1000')).json()) as { repositories: string[] };
      const names = cat.repositories.filter((r) => r.startsWith(`${opts.project}/`));
      const page = Number(u.searchParams.get('page') ?? 1);
      const size = Number(u.searchParams.get('page_size') ?? 10);
      return json(
        200,
        names.slice((page - 1) * size, page * size).map((name) => ({ name })),
        { 'x-total-count': String(names.length) },
      );
    }
    const art = /^\/repositories\/([^/]+)\/artifacts(?:\/([^/]+))?$/.exec(rest);
    if (!art) return json(404, { errors: [{ code: 'NOT_FOUND' }] });
    // Harbor's rule: the repository segment is double-encoded.
    const name = `${opts.project}/${decodeURIComponent(decodeURIComponent(art[1]!))}`;
    const ref = art[2] ? decodeURIComponent(art[2]) : null;
    if (method === 'DELETE' && ref) {
      if (!may('artifact:delete')) return forbidden();
      const res = await reg(`${name}/manifests/${ref}`, { method: 'DELETE' });
      return res.status === 202 ? json(200, {}) : json(404, { errors: [{ code: 'NOT_FOUND' }] });
    }
    if (method !== 'GET') return json(405, {});
    if (!may(ref ? 'artifact:read' : 'artifact:list')) return forbidden();
    if (ref) {
      const a = await artifact(name, ref);
      return a ? json(200, a) : json(404, { errors: [{ code: 'NOT_FOUND' }] });
    }
    const t = await reg(`${name}/tags/list`);
    if (t.status !== 200) return json(404, { errors: [{ code: 'NOT_FOUND' }] });
    const byDigest = new Map<string, Artifact>();
    for (const tag of ((await t.json()) as { tags: string[] | null }).tags ?? []) {
      const a = await artifact(name, tag);
      if (!a) continue;
      const one = byDigest.get(a.digest) ?? a;
      one.tags.push({ name: tag });
      byDigest.set(a.digest, one);
    }
    const page = Number(u.searchParams.get('page') ?? 1);
    const size = Number(u.searchParams.get('page_size') ?? 10);
    return json(200, [...byDigest.values()].slice((page - 1) * size, page * size));
  };

  const v2 = async (method: string, u: URL, init: RequestInit): Promise<Response> => {
    const acc = who(init);
    if (acc === 'bad' || acc === 'none') {
      return new Response('{"errors":[{"code":"UNAUTHORIZED"}]}', {
        status: 401,
        headers: { 'www-authenticate': 'Basic realm="harbor"', 'content-type': 'application/json' },
      });
    }
    const actions: RegistryAction[] = acc.actions.filter((a): a is RegistryAction => a !== 'list');
    const scoped = inProcessFetch(
      () => app,
      () => `Bearer ${tokens.mint({ sub: 'robot', repos: [`${opts.project}/*`], actions, ttlMs: 60_000 })}`,
      none,
    );
    const headers = new Headers(init.headers);
    headers.delete('authorization');
    const h: Record<string, string> = {};
    headers.forEach((v, k) => (h[k] = v));
    return scoped(`${BUILTIN_REGISTRY_ORIGIN}${u.pathname}${u.search}`, { ...init, method, headers: h });
  };

  const fetchFn: FetchLike = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin !== origin)
      return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
    const method = init.method ?? 'GET';
    seen.push(`${method} ${u.pathname}${u.search}`);
    if (u.pathname.startsWith('/api/v2.0/')) return api(method, u, init);
    if (u.pathname.startsWith('/v2/')) return v2(method, u, init);
    return new Response('not found', { status: 404 });
  };

  return {
    origin,
    fetch: fetchFn,
    seen,
    async close() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
