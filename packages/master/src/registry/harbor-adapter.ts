/**
 * Harbor on the integration core (SPEC §17.44.2, task VM-835): the `harbor` registry adapter. Auth `basic` with a
 * Harbor user or — the recommended login — a **robot account** (`robot$<project>+<name>` or a system robot
 * `robot$<name>`) and its secret; setting `project` (the Harbor project = the images' namespace; `namespace` is
 * accepted too, as an external setting migrates with it); `auth.extra.pull_secret` + setting `pull_robot` = a
 * read-only robot for joining machines.
 *
 * Harbor's `/v2/_catalog` needs a system admin, so the catalog and the cleanup go through the Harbor API instead:
 * repositories of the project, artifacts with their tags (`extra_attrs.created` = the image config's `created`) and
 * delete by digest. Test checks the server (`/api/v2.0/systeminfo`), the project (missing, no access; a robot without
 * `project` `read` — what Harbor's UI creates — is refused `/projects/<name>` but finds it by `/projects?name=`, VM-1181)
 * and reads what the login may do from Harbor's permission API (`/users/current/permissions?scope=/project/<id>`):
 * `repository` `pull`, `push`, `list` and `artifact` `read`, `list`, `delete` (the Harbor API's artifact calls check the
 * artifact resource, VM-1181); a Harbor that refuses that call falls back to listing the project's repositories (push
 * assumed, delete unknown). A tag retention policy on the project is named, as Harbor deletes images itself then.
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
import { CatalogError, indexCreated, type CatalogTarget, type ManifestInfo, type RegistryCatalog } from './catalog.js';
import { credentialFacet } from './facet.js';

const TIMEOUT_MS = 10_000;
const PAGE = 100;
const API = '/api/v2.0';

type Answer = { status: number; body: unknown } | { error: string };

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The Harbor project of a config: `settings.project`, else `settings.namespace`. */
export function harborProject(cfg: Pick<IntegrationConfig, 'settings'>): string | null {
  return str(cfg.settings.project) ?? str(cfg.settings.namespace);
}

/** `robot$…` logins are robot accounts (Harbor names them so; `$` never appears in a user name). */
export const isRobot = (username: string | null): boolean => !!username && username.startsWith('robot$');

/** A repository's path segment in the Harbor API: the name below the project, `/` double-encoded (Harbor's rule). */
function repoPath(name: string): { project: string; repo: string } {
  const i = name.indexOf('/');
  const project = name.slice(0, i);
  const rest = name.slice(i + 1);
  return {
    project: encodeURIComponent(project),
    repo: encodeURIComponent(encodeURIComponent(rest)),
  };
}

/** The catalog over the Harbor API (robots cannot list `/v2/_catalog`). */
export function harborCatalog(opts: { fetch?: FetchLike; timeoutMs?: number } = {}): RegistryCatalog {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const call = async (t: CatalogTarget, method: string, path: string): Promise<Response> => {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (t.password !== null) {
      headers.authorization = `Basic ${Buffer.from(`${t.username ?? ''}:${t.password}`).toString('base64')}`;
    }
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(`${t.origin}${API}${path}`, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new CatalogError(
        'unreachable',
        `${new URL(t.origin).host} is not reachable (${fetchFailure(err, timeoutMs)})`,
      );
    }
    if (res.status === 401) {
      await res.body?.cancel();
      throw new CatalogError('unauthorized', `Harbor refused the login for ${method} ${path.split('?')[0]} (401)`);
    }
    return res;
  };
  const fail = async (res: Response, what: string): Promise<never> => {
    await res.body?.cancel();
    if (res.status === 403) throw new CatalogError('unauthorized', `${what}: the login may not (Harbor answered 403)`);
    throw new CatalogError('failed', `${what}: Harbor answered ${res.status}`);
  };
  type Artifact = {
    digest?: unknown;
    size?: unknown;
    tags?: { name?: unknown }[] | null;
    extra_attrs?: unknown;
    /** An index: the artifacts it points to. */
    references?:
      | { child_digest?: unknown; platform?: { os?: unknown } | null; annotations?: Record<string, unknown> | null }[]
      | null;
  };
  const info = (a: Artifact): ManifestInfo | null => {
    if (typeof a.digest !== 'string') return null;
    const created = (a.extra_attrs as { created?: unknown } | null | undefined)?.created;
    return {
      digest: a.digest,
      size_bytes: typeof a.size === 'number' ? a.size : null,
      created: typeof created === 'string' && !Number.isNaN(Date.parse(created)) ? created : null,
    };
  };
  const artifact = (t: CatalogTarget, name: string, ref: string): Promise<Response> => {
    const { project, repo } = repoPath(name);
    return call(
      t,
      'GET',
      `/projects/${project}/repositories/${repo}/artifacts/${encodeURIComponent(ref)}?with_tag=false`,
    );
  };
  return {
    async repositories(t, prefix) {
      const project = prefix.split('/')[0] ?? '';
      if (!project) return [];
      const out: string[] = [];
      for (let page = 1; page <= 100; page++) {
        const res = await call(
          t,
          'GET',
          `/projects/${encodeURIComponent(project)}/repositories?page=${page}&page_size=${PAGE}`,
        );
        if (res.status === 404) {
          await res.body?.cancel();
          return [];
        }
        if (!res.ok) await fail(res, `listing the repositories of ${project}`);
        const list = ((await res.json().catch(() => [])) as { name?: unknown }[]) ?? [];
        for (const r of list) if (typeof r.name === 'string' && r.name.startsWith(prefix)) out.push(r.name);
        if (list.length < PAGE) break;
      }
      return out;
    },

    async tags(t, name) {
      const { project, repo } = repoPath(name);
      const out: string[] = [];
      for (let page = 1; page <= 100; page++) {
        const res = await call(
          t,
          'GET',
          `/projects/${project}/repositories/${repo}/artifacts?with_tag=true&page=${page}&page_size=${PAGE}`,
        );
        if (res.status === 404) {
          await res.body?.cancel();
          return out;
        }
        if (!res.ok) await fail(res, `listing the tags of ${name} (needs artifact list)`);
        const list = ((await res.json().catch(() => [])) as Artifact[]) ?? [];
        for (const a of list) for (const tag of a.tags ?? []) if (typeof tag.name === 'string') out.push(tag.name);
        if (list.length < PAGE) break;
      }
      return out;
    },

    async manifest(t, name, tag) {
      const res = await artifact(t, name, tag);
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) await fail(res, `${name}:${tag}`);
      const body = (await res.json().catch(() => ({}))) as Artifact;
      const own = info(body);
      if (!own || !body.references?.length) return own;
      // An index has no config of its own: the date is its first platform image's.
      const entries = body.references.map((r) => ({ ...r, digest: r.child_digest }));
      const created = await indexCreated(entries, async (digest) => {
        const child = await artifact(t, name, digest);
        if (child.ok) return info((await child.json().catch(() => ({}))) as Artifact)?.created ?? null;
        await child.body?.cancel();
        return null;
      });
      return {
        ...own,
        created: own.created ?? created,
        manifests: entries.flatMap((e) => (typeof e.digest === 'string' ? [e.digest] : [])),
      };
    },

    async remove(t, name, digest) {
      const { project, repo } = repoPath(name);
      const res = await call(t, 'DELETE', `/projects/${project}/repositories/${repo}/artifacts/${digest}`);
      await res.body?.cancel();
      if (res.status === 200 || res.status === 202 || res.status === 404) return;
      if (res.status === 403) {
        throw new CatalogError(
          'unsupported',
          'the Harbor login may not delete artifacts (give the robot account the artifact delete permission)',
        );
      }
      throw new CatalogError('failed', `deleting ${name}@${digest}: Harbor answered ${res.status}`);
    },
  };
}

export interface HarborAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** What one Test found about the login and the project. */
type Probe =
  | {
      ok: true;
      version: string | null;
      project: { id: number; retention: number | null };
      caps: IntegrationCapability[];
    }
  | { ok: false; reachable: boolean; revoked: boolean; error: string; version?: string | null };

export class HarborRegistryAdapter implements IntegrationAdapter {
  readonly name = 'harbor';
  readonly kinds: readonly IntegrationKind[] = ['registry'];
  readonly authMethods = ['basic', 'token'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly settingsSchema = z
    .object({
      project: z.string().max(255).optional(),
      // Alias of `project` for migrated settings only: deprecated, so the dialog does not offer it (VM-1176).
      namespace: z.string().max(255).optional().meta({ deprecated: true }),
      pull_robot: z.string().max(255).optional(),
    })
    .passthrough();
  readonly facets = {
    registry: (cfg: IntegrationConfig): RegistryFacet =>
      credentialFacet(cfg, {
        catalog: this.catalog,
        namespace: harborProject(cfg),
        username: () => cfg.auth.username,
        secret: () => cfg.auth.secret,
        pullUsername: () => str(cfg.settings.pull_robot) ?? cfg.auth.username,
      }),
  };
  private readonly catalog: RegistryCatalog;

  constructor(private readonly opts: HarborAdapterOptions = {}) {
    this.catalog = harborCatalog(opts);
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private async api(cfg: IntegrationConfig, path: string, headers: Record<string, string> = {}): Promise<Answer> {
    const h: Record<string, string> = { accept: 'application/json', ...headers };
    if (cfg.auth.secret) {
      h.authorization = `Basic ${Buffer.from(`${cfg.auth.username ?? ''}:${cfg.auth.secret}`).toString('base64')}`;
    }
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${(cfg.url ?? '').replace(/\/+$/, '')}${API}${path}`, {
        method: 'GET',
        headers: h,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      return { error: `Harbor is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  }

  /**
   * The project by name. A robot whose permissions hold no `project` `read` (Harbor's UI creates robots so) is refused
   * `/projects/<name>` (403) but sees the project in the listing: the exact name match of `/projects?name=` stands in.
   */
  private async project(cfg: IntegrationConfig, name: string): Promise<Answer> {
    const p = await this.api(cfg, `/projects/${encodeURIComponent(name)}`, { 'x-is-resource-name': 'true' });
    if ('error' in p || p.status !== 403) return p;
    const list = await this.api(cfg, `/projects?name=${encodeURIComponent(name)}&page=1&page_size=${PAGE}`);
    if ('error' in list || list.status !== 200 || !Array.isArray(list.body)) return p;
    const hit = (list.body as { name?: unknown }[]).find((x) => x.name === name);
    return hit ? { status: 200, body: hit } : p;
  }

  private async probe(cfg: IntegrationConfig): Promise<Probe> {
    const sys = await this.api(cfg, '/systeminfo');
    if ('error' in sys) return { ok: false, reachable: false, revoked: false, error: sys.error };
    const version = str((sys.body as { harbor_version?: unknown } | undefined)?.harbor_version);
    if (sys.status === 401) {
      return {
        ok: false,
        reachable: true,
        revoked: true,
        error: 'Harbor rejected the login (401): revoked, expired or wrong',
      };
    }
    if (sys.status !== 200 || !version) {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        error: `the URL answered ${sys.status} for ${API}/systeminfo: not a Harbor (2.x)`,
      };
    }
    const name = harborProject(cfg);
    if (!name) return { ok: false, reachable: true, revoked: false, version, error: 'settings.project is not set' };
    if (!cfg.auth.secret) {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        version,
        error: 'no Harbor login: set a robot account and its secret',
      };
    }
    const p = await this.project(cfg, name);
    if ('error' in p) return { ok: false, reachable: false, revoked: false, error: p.error };
    if (p.status === 401) {
      return {
        ok: false,
        reachable: true,
        revoked: true,
        version,
        error: 'Harbor rejected the login (401): revoked, expired or wrong',
      };
    }
    if (p.status === 404 || p.status === 403) {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        version,
        error:
          p.status === 404
            ? `Harbor has no project ${name} (create it in Harbor, or set settings.project)`
            : `the login has no access to the Harbor project ${name} (403: give it project read or repository permissions there)`,
      };
    }
    const body = p.body as { project_id?: unknown; metadata?: { retention_id?: unknown } } | undefined;
    if (p.status !== 200 || typeof body?.project_id !== 'number') {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        version,
        error: `Harbor answered ${p.status} for project ${name}`,
      };
    }
    const retentionRaw = body.metadata?.retention_id;
    const retention = retentionRaw === undefined || retentionRaw === null ? null : Number(retentionRaw);
    const project = { id: body.project_id, retention: Number.isFinite(retention) ? retention : null };
    return { ok: true, version, project, caps: await this.capabilitiesOf(cfg, name, project) };
  }

  /** What the login may do in the project: Harbor's permission API, else a listing probe. */
  private async capabilitiesOf(
    cfg: IntegrationConfig,
    name: string,
    project: { id: number; retention: number | null },
  ): Promise<IntegrationCapability[]> {
    const retention =
      project.retention !== null
        ? `the project has a Harbor tag retention policy (id ${project.retention}): Harbor deletes images by it too`
        : null;
    const perms = await this.api(cfg, `/users/current/permissions?scope=/project/${project.id}&relative=true`);
    if (!('error' in perms) && perms.status === 200 && Array.isArray(perms.body)) {
      const has = new Set(
        (perms.body as { resource?: unknown; action?: unknown }[])
          .filter((x) => x.resource === 'repository' || x.resource === 'artifact')
          .map((x) => `${String(x.resource)}:${String(x.action)}`),
      );
      const who = isRobot(cfg.auth.username) ? 'robot account' : 'user';
      /** A capability needing every scope of `need` (`resource:action`); the missing ones are named. */
      const cap = (capName: string, need: string[], detail: string | null = null): IntegrationCapability => {
        const missing = need.filter((n) => !has.has(n));
        return missing.length === 0
          ? { name: capName, ok: true, missing_scopes: [], detail }
          : {
              name: capName,
              ok: false,
              missing_scopes: missing,
              detail: `the ${who} lacks ${missing.map((m) => m.replace(':', ' ')).join(', ')} in ${name}`,
            };
      };
      return [
        cap('registry.pull', ['repository:pull']),
        cap('registry.push', ['repository:push']),
        // The cleanup deletes through the Harbor API, which checks artifact delete (VM-1181).
        cap('registry.delete', ['artifact:delete'], retention),
        // Repositories (list, or pull as older Harbors grant it), then their artifacts with tags (list, read).
        cap('registry.catalog', [
          has.has('repository:list') || !has.has('repository:pull') ? 'repository:list' : 'repository:pull',
          'artifact:list',
          'artifact:read',
        ]),
      ];
    }
    // No permission API for this login: what a listing shows.
    const list = await this.api(cfg, `/projects/${encodeURIComponent(name)}/repositories?page=1&page_size=1`);
    const listed = !('error' in list) && list.status === 200;
    const denied = listed ? null : `the login cannot list the repositories of ${name}`;
    return [
      { name: 'registry.pull', ok: listed, missing_scopes: listed ? [] : ['repository:pull'], detail: denied },
      {
        name: 'registry.push',
        ok: listed,
        missing_scopes: [],
        detail: listed ? 'assumed: Harbor did not list the permissions' : denied,
      },
      {
        name: 'registry.delete',
        ok: false,
        missing_scopes: [],
        detail: ['not detectable without deleting an artifact (a cleanup reports it)', retention]
          .filter(Boolean)
          .join('; '),
      },
      { name: 'registry.catalog', ok: listed, missing_scopes: listed ? [] : ['repository:list'], detail: denied },
    ];
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok)
      return { ok: false, reachable: r.reachable, version: r.version ?? null, capabilities: [], error: r.error };
    return {
      ok: true,
      reachable: true,
      version: r.version,
      identity: `${cfg.auth.username ?? ''}${isRobot(cfg.auth.username) ? ' (robot account)' : ''}`,
      capabilities: r.caps,
      error: null,
    };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.probe(cfg);
    if (!r.ok) throw new Error(r.error);
    return r.caps;
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const name = harborProject(cfg);
    if (!name) return { ok: false, error: 'settings.project is not set' };
    const p = await this.project(cfg, name);
    if ('error' in p) return { ok: false, error: p.error };
    if (p.status === 401) return { ok: false, error: 'Harbor rejected the login (401)', revoked: true };
    return p.status === 200 ? { ok: true } : { ok: false, error: `Harbor answered ${p.status} for project ${name}` };
  }
}
