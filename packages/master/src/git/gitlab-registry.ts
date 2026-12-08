/**
 * GitLab's container registry on the integration core (SPEC §17.44.2, task VM-837): the `registry` facet of the
 * `gitlab` adapter, so one GitLab integration serves a project as git host and registry.
 *
 * Where: `settings.registry_url` (a self-managed registry, e.g. `https://registry.gitlab.example.com` or
 * `https://gitlab.example.com:5050`), else `https://registry.gitlab.com` for gitlab.com. GitLab keeps images inside
 * projects (`<registry>/<group>/<project>/<image>`) and the platform names its images flat under the namespace
 * (`<ns>/<project slug>-<image>`, `<ns>/vibemachine-run`), so the namespace is a **project path**:
 * `settings.registry_namespace`, else `<owner>/vibemachine-images`. That project must exist (GitLab creates none on
 * push). Login: the integration's access token as the password (`read_registry` pulls,
 * `write_registry` pushes); GitLab ignores the login name for access tokens, so `auth.username` or `vibemachine`.
 * A read-only `extra.pull_secret` (a deploy token with `read_registry`) serves pull-only logins; its name is
 * `settings.pull_username`.
 *
 * The registry has no usable `/v2/_catalog` for non-admins, so the catalog goes through GitLab's REST API: repositories
 * of a group (`/groups/:id/registry/repositories`) or of a user's projects, a repository's tags
 * (`/projects/:id/registry/repositories/:repo/tags`) and tag deletes (`api` scope, Maintainer). Manifests (digest,
 * size, the config's `created`) are read from the registry itself. Deleting by digest deletes every tag on it; GitLab's
 * garbage collection frees the blobs later. Cleanup policies of GitLab itself (expiration policies) are not touched.
 */
import type { IntegrationConfig, RegistryFacet } from '@vibem/shared';
import { CatalogError, httpRegistryCatalog, type CatalogTarget, type RegistryCatalog } from '../registry/catalog.js';
import { credentialFacet } from '../registry/facet.js';
import { fetchFailure, type FetchLike } from './fetch.js';

/** gitlab.com's registry. */
export const GITLAB_COM_REGISTRY = 'https://registry.gitlab.com';
const PAGE = 100;
const MAX_PAGES = 50;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** gitlab.com (or no URL = gitlab.com). */
function isGitlabCom(url: string | null | undefined): boolean {
  if (!url) return true;
  try {
    return ['gitlab.com', 'www.gitlab.com'].includes(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The registry origin of a GitLab integration; null = a self-managed GitLab without `settings.registry_url`. */
export function gitlabRegistryOrigin(cfg: Pick<IntegrationConfig, 'url' | 'settings'>): string | null {
  const set = str(cfg.settings.registry_url);
  if (set) {
    try {
      const u = new URL(set);
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.origin;
    } catch {
      // not a URL: fall through to the error of the facet
    }
    return null;
  }
  return isGitlabCom(cfg.url) ? GITLAB_COM_REGISTRY : null;
}

/** The GitLab web URL a registry origin belongs to when that is known without an integration (gitlab.com's). */
export function gitlabUrlOfRegistry(origin: string): string | null {
  return origin.replace(/\/+$/, '').toLowerCase() === GITLAB_COM_REGISTRY ? 'https://gitlab.com' : null;
}

/** The images project when none is set: `<owner>/vibemachine-images`. */
export const GITLAB_IMAGES_PROJECT = 'vibemachine-images';

/**
 * The project path images go under: `registry_namespace`, else `<owner>/vibemachine-images`; lower case (Docker
 * names). Null without either.
 */
export function gitlabRegistryNamespace(cfg: Pick<IntegrationConfig, 'settings'>): string | null {
  const trim = (v: string) => v.replace(/^\/+|\/+$/g, '');
  const set = str(cfg.settings.registry_namespace);
  const owner = str(cfg.settings.owner);
  const ns = set ? trim(set) : owner ? `${trim(owner)}/${GITLAB_IMAGES_PROJECT}` : null;
  return ns ? ns.toLowerCase() : null;
}

interface GlRepository {
  id: number;
  path: string;
  project_id: number;
}

/**
 * The catalog of a GitLab registry: REST API calls to `api` (`<gitlab>/api/v4`) with the target's password as
 * `PRIVATE-TOKEN`, manifests from the registry at the target's origin. Repository ids are looked up per name once.
 */
export function gitlabRegistryCatalog(opts: { api: string; fetch?: FetchLike; timeoutMs?: number }): RegistryCatalog {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const registry = httpRegistryCatalog(opts.fetch ? { fetch: opts.fetch, timeoutMs } : { timeoutMs });
  const ids = new Map<string, { project: number; repo: number } | null>();

  const call = async (t: CatalogTarget, method: string, path: string): Promise<Response> => {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (t.password) headers['private-token'] = t.password;
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(`${opts.api}${path}`, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new CatalogError('unreachable', `GitLab is not reachable (${fetchFailure(err, timeoutMs)})`);
    }
    if (res.status === 401) {
      await res.body?.cancel();
      throw new CatalogError('unauthorized', 'GitLab refused the token (401): revoked, expired or wrong');
    }
    return res;
  };
  const fail = async (res: Response, what: string): Promise<never> => {
    await res.body?.cancel();
    if (res.status === 403) {
      throw new CatalogError('unauthorized', `${what}: the token may not (GitLab answered 403; needs read_api)`);
    }
    throw new CatalogError('failed', `${what}: GitLab answered ${res.status}`);
  };
  /** Every page of a list; null when the first page is a 404. */
  const pages = async <T>(t: CatalogTarget, path: string, what: string): Promise<T[] | null> => {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await call(t, 'GET', `${path}${sep}per_page=${PAGE}&page=${page}`);
      if (res.status === 404) {
        await res.body?.cancel();
        return page === 1 ? null : out;
      }
      if (!res.ok) await fail(res, what);
      const list = (await res.json().catch(() => [])) as T[];
      if (!Array.isArray(list)) break;
      out.push(...list);
      if (list.length < PAGE) break;
    }
    return out;
  };
  const enc = encodeURIComponent;
  const valid = (r: Partial<GlRepository>): r is GlRepository =>
    typeof r.id === 'number' && typeof r.path === 'string' && typeof r.project_id === 'number';

  /** The project and repository ids of `name` (`group/project[/image]`); null when no such repository. */
  const resolve = async (t: CatalogTarget, name: string): Promise<{ project: number; repo: number } | null> => {
    if (ids.has(name)) return ids.get(name)!;
    const segs = name.split('/');
    let found: { project: number; repo: number } | null = null;
    // The longest prefix that is a project holds it (a project path has a namespace: two segments at least).
    for (let i = segs.length; i >= 2; i--) {
      const project = segs.slice(0, i).join('/');
      const repos = await pages<Partial<GlRepository>>(
        t,
        `/projects/${enc(project)}/registry/repositories`,
        `listing the registry of ${project}`,
      );
      if (repos === null) continue;
      const hit = repos.filter(valid).find((r) => r.path.toLowerCase() === name.toLowerCase());
      found = hit ? { project: hit.project_id, repo: hit.id } : null;
      break;
    }
    if (found) ids.set(name, found);
    return found;
  };
  const tagNames = async (t: CatalogTarget, at: { project: number; repo: number }, name: string) =>
    (
      (await pages<{ name?: unknown }>(
        t,
        `/projects/${at.project}/registry/repositories/${at.repo}/tags`,
        `listing the tags of ${name}`,
      )) ?? []
    )
      .map((x) => x.name)
      .filter((x): x is string => typeof x === 'string');

  return {
    async repositories(t, prefix) {
      // `group/sub/` names the namespace itself; `group/ap` a name prefix within `group`.
      const ns = prefix.endsWith('/') ? prefix.replace(/\/+$/, '') : prefix.split('/').slice(0, -1).join('/');
      if (!ns) return [];
      // The namespace is usually a project (the images project), else a group, else a user.
      let repos =
        (ns.includes('/')
          ? await pages<Partial<GlRepository>>(
              t,
              `/projects/${enc(ns)}/registry/repositories`,
              `listing the registry of ${ns}`,
            )
          : null) ??
        (await pages<Partial<GlRepository>>(
          t,
          `/groups/${enc(ns)}/registry/repositories`,
          `listing the registry of ${ns}`,
        ));
      if (repos === null) {
        // A user namespace: the registries of the user's projects.
        const projects = await pages<{ id?: unknown }>(t, `/users/${enc(ns)}/projects?simple=true`, `listing ${ns}`);
        repos = [];
        for (const p of projects ?? []) {
          if (typeof p.id !== 'number') continue;
          repos.push(
            ...((await pages<Partial<GlRepository>>(
              t,
              `/projects/${p.id}/registry/repositories`,
              `listing the registry of ${ns}`,
            )) ?? []),
          );
        }
      }
      const out = repos.filter(valid).filter((r) => r.path.toLowerCase().startsWith(prefix.toLowerCase()));
      for (const r of out) ids.set(r.path, { project: r.project_id, repo: r.id });
      return out.map((r) => r.path);
    },

    async tags(t, name) {
      const at = await resolve(t, name);
      return at ? tagNames(t, at, name) : [];
    },

    manifest(t, name, tag) {
      return registry.manifest(t, name, tag);
    },

    async remove(t, name, digest) {
      const at = await resolve(t, name);
      if (!at) return;
      for (const tag of await tagNames(t, at, name)) {
        const m = await registry.manifest(t, name, tag);
        if (m?.digest !== digest) continue;
        const res = await call(
          t,
          'DELETE',
          `/projects/${at.project}/registry/repositories/${at.repo}/tags/${enc(tag)}`,
        );
        await res.body?.cancel();
        if (res.ok || res.status === 404) continue;
        if (res.status === 403) {
          throw new CatalogError(
            'unsupported',
            'the GitLab token may not delete registry tags (needs the api scope and the Maintainer role)',
          );
        }
        throw new CatalogError('failed', `deleting ${name}:${tag}: GitLab answered ${res.status}`);
      }
    },
  };
}

/**
 * The registry facet of a GitLab integration. A self-managed GitLab without `settings.registry_url` fails with a
 * `CatalogError` that says to set it.
 */
export function gitlabRegistryFacet(cfg: IntegrationConfig, catalog: RegistryCatalog): RegistryFacet {
  const origin = gitlabRegistryOrigin(cfg);
  if (!origin) {
    throw new CatalogError(
      'failed',
      `the GitLab integration ${cfg.name} has no registry address: set settings.registry_url (the container registry URL of this GitLab)`,
    );
  }
  return credentialFacet(
    { ...cfg, url: origin },
    {
      catalog,
      namespace: gitlabRegistryNamespace(cfg),
      username: () => cfg.auth.username ?? 'vibemachine',
      secret: () => cfg.auth.secret,
      pullUsername: () => str(cfg.settings.pull_username) ?? cfg.auth.username ?? 'vibemachine',
    },
  );
}
