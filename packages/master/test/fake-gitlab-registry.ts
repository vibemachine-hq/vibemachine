/**
 * Fake GitLab with its container registry for the `gitlab` adapter's registry tests (task VM-837): the REST v4 calls
 * the adapter makes (namespaces, projects, `/groups|projects/:id/registry/repositories`, tags and tag deletes, a user's
 * projects) and the registry at `/v2/`, over the master's real built-in registry ({@link startRegistryBackend}).
 * Shapes follow GitLab's documented answers (REST v4, GitLab 17); like real GitLab the registry only takes images
 * inside an existing project (`<group>/<project>[/<image>]`), and a tag delete removes the manifest it points to. The
 * live suite (`VIBEM_IT_GITLAB_REGISTRY_*`) checks them against a real GitLab.
 */
import type { FetchLike } from '../src/git/fetch.js';
import type { RegistryAction } from '../src/registry/builtin/auth.js';
import { startRegistryBackend } from './fake-registry-backend.js';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));

export interface FakeGitlabToken {
  username: string;
  scopes: readonly string[];
}

export interface FakeGitlab {
  fetch: FetchLike;
  seen: string[];
  /** Project paths (`group/name`) that exist now. */
  projects(): string[];
  close(): Promise<void>;
}

export async function startFakeGitlab(opts: {
  /** gitlab.com by default; its registry at registry.gitlab.com. */
  url?: string;
  registry?: string;
  tokens: Record<string, FakeGitlabToken>;
  groups: readonly string[];
  /** Existing projects (`group/name` or `user/name`). */
  projects?: readonly string[];
}): Promise<FakeGitlab> {
  const backend = await startRegistryBackend();
  const web = (opts.url ?? 'https://gitlab.com').replace(/\/+$/, '');
  const registryOrigin = opts.registry ?? 'https://registry.gitlab.com';
  const seen: string[] = [];
  const projects = new Map<string, number>((opts.projects ?? []).map((p, i) => [p, 101 + i]));
  const repoIds = new Map<string, number>();
  const repoId = (path: string) => {
    if (!repoIds.has(path)) repoIds.set(path, 9001 + repoIds.size);
    return repoIds.get(path)!;
  };
  const tokenOf = (init: RequestInit) => opts.tokens[new Headers(init.headers).get('private-token') ?? ''];
  const has = (t: FakeGitlabToken, ...any: string[]) => any.some((s) => t.scopes.includes(s));
  /** The project holding an image path: the longest existing project prefix. */
  const projectOf = (path: string): string | null => {
    const segs = path.split('/');
    for (let i = segs.length; i >= 2; i--) {
      const p = segs.slice(0, i).join('/');
      if (projects.has(p)) return p;
    }
    return null;
  };
  const projectView = (path: string) => ({
    id: projects.get(path)!,
    name: path.split('/').pop(),
    path: path.split('/').pop(),
    path_with_namespace: path,
    namespace: { full_path: path.split('/').slice(0, -1).join('/') },
    http_url_to_repo: `${web}/${path}.git`,
    web_url: `${web}/${path}`,
    default_branch: 'main',
    visibility: 'private',
    empty_repo: true,
  });
  const reposOf = async (project: string) =>
    (await backend.repositories(`${project}`))
      .filter((r) => projectOf(r) === project)
      .map((r) => ({ id: repoId(r), name: r.slice(project.length + 1), path: r, project_id: projects.get(project)! }));
  const byId = (id: string) => [...projects].find(([, v]) => String(v) === id)?.[0] ?? null;
  const page = <T>(u: URL, list: T[]) => {
    const n = Number(u.searchParams.get('page') ?? 1);
    const per = Number(u.searchParams.get('per_page') ?? 20);
    return list.slice((n - 1) * per, n * per);
  };

  const api = async (method: string, u: URL, init: RequestInit): Promise<Response> => {
    const tok = tokenOf(init);
    if (!tok) return json(401, { message: '401 Unauthorized' });
    const p = u.pathname.slice('/api/v4'.length);
    if (p === '/user') return json(200, { username: tok.username, bot: false });
    if (p === '/personal_access_tokens/self') return json(200, { scopes: tok.scopes, active: true });
    if (p === '/version') return json(200, { version: '17.5.2' });
    const read = has(tok, 'api', 'read_api');
    let m = /^\/namespaces\/([^/]+)$/.exec(p);
    if (m) {
      const ns = decodeURIComponent(m[1]!);
      const kind = opts.groups.includes(ns) ? 'group' : ns === tok.username ? 'user' : null;
      return kind ? json(200, { id: 7, full_path: ns, path: ns, kind }) : json(404, { message: '404 Not Found' });
    }
    if (p === '/projects' && method === 'POST') {
      if (!has(tok, 'api')) return json(403, { message: '403 Forbidden' });
      const body = JSON.parse(String(init.body ?? '{}')) as { path?: string };
      const owner = opts.groups[0]!;
      const path = `${owner}/${body.path}`;
      if (projects.has(path)) return json(400, { message: { name: ['has already been taken'] } });
      projects.set(path, 101 + projects.size);
      return json(201, projectView(path));
    }
    if (!read) return json(403, { message: '403 Forbidden - insufficient_scope' });
    m = /^\/groups\/([^/]+)\/registry\/repositories$/.exec(p);
    if (m) {
      const group = decodeURIComponent(m[1]!);
      if (!opts.groups.includes(group)) return json(404, { message: '404 Group Not Found' });
      const list = [];
      for (const project of projects.keys())
        if (project.startsWith(`${group}/`)) list.push(...(await reposOf(project)));
      return json(200, page(u, list));
    }
    m = /^\/users\/([^/]+)\/projects$/.exec(p);
    if (m) {
      const user = decodeURIComponent(m[1]!);
      if (opts.groups.includes(user)) return json(404, { message: '404 User Not Found' });
      const list = [...projects.keys()].filter((x) => x.startsWith(`${user}/`)).map(projectView);
      return json(200, page(u, list));
    }
    m = /^\/projects\/([^/]+)(\/registry\/repositories(?:\/(\d+)\/tags(?:\/([^/]+))?)?)?$/.exec(p);
    if (!m) return json(404, { message: '404 Not Found' });
    const ref = decodeURIComponent(m[1]!);
    const project = /^\d+$/.test(ref) ? byId(ref) : projects.has(ref) ? ref : null;
    if (!project) return json(404, { message: '404 Project Not Found' });
    if (!m[2]) return json(200, projectView(project));
    if (!m[3]) return json(200, page(u, await reposOf(project)));
    const repo = (await reposOf(project)).find((r) => String(r.id) === m![3]);
    if (!repo) return json(404, { message: '404 Repository Not Found' });
    const tags = await backend.tags(repo.path);
    if (!m[4])
      return json(
        200,
        page(
          u,
          tags.map((name) => ({ name, path: `${repo.path}:${name}` })),
        ),
      );
    const tag = decodeURIComponent(m[4]);
    if (!tags.includes(tag)) return json(404, { message: '404 Tag Not Found' });
    if (method === 'DELETE') {
      if (!has(tok, 'api')) return json(403, { message: '403 Forbidden' });
      const img = await backend.image(repo.path, tag);
      if (img) await backend.reg(`${repo.path}/manifests/${img.digest}`, { method: 'DELETE' });
      return json(200, {});
    }
    const img = await backend.image(repo.path, tag);
    return json(200, { name: tag, digest: img?.digest, total_size: img?.size, created_at: img?.created });
  };

  const registry = (u: URL, init: RequestInit): Promise<Response> => {
    const m = /^Basic (.+)$/.exec(new Headers(init.headers).get('authorization') ?? '');
    const pass = m ? Buffer.from(m[1]!, 'base64').toString().split(':').slice(1).join(':') : '';
    const tok = opts.tokens[pass];
    if (!tok) {
      return Promise.resolve(
        new Response('{"errors":[{"code":"UNAUTHORIZED"}]}', {
          status: 401,
          headers: { 'www-authenticate': 'Basic realm="GitLab"', 'content-type': 'application/json' },
        }),
      );
    }
    const name = /^\/v2\/(.+?)\/(?:blobs|manifests|tags)\//.exec(u.pathname)?.[1] ?? '';
    if (name && !projectOf(name)) {
      return Promise.resolve(json(404, { errors: [{ code: 'NAME_UNKNOWN', message: 'project not found' }] }));
    }
    const actions: RegistryAction[] = [];
    if (has(tok, 'read_registry', 'write_registry')) actions.push('pull');
    if (has(tok, 'write_registry')) actions.push('push');
    return backend.forward(u, init, actions);
  };

  return {
    seen,
    projects: () => [...projects.keys()],
    fetch: (url, init = {}) => {
      const u = new URL(url);
      const method = init.method ?? 'GET';
      seen.push(`${method} ${u.host}${u.pathname}${u.search}`);
      if (u.origin === new URL(web).origin && u.pathname.startsWith('/api/v4/')) return api(method, u, init);
      if (u.origin === registryOrigin && u.pathname.startsWith('/v2/')) return registry(u, init);
      return refused();
    },
    close: () => backend.close(),
  };
}
