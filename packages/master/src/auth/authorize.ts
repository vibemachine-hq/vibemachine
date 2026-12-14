import type { JsonObject, RouteDef } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { permissionDenied } from './permissions.js';
import type { PermissionEntry } from '@vibem/shared';
import type { Grant } from './tokens.js';

/**
 * The project a request is about, for project isolation of controller/run tokens:
 * `none` = the request names no project (lists; handlers filter with `projectRestriction`),
 * `global` = an object that belongs to no project (global inbox item), `missing` = the named object does not exist.
 */
export type AccessTarget =
  { kind: 'none' } | { kind: 'global' } | { kind: 'missing' } | { kind: 'project'; id: string };

export interface RequestParts {
  params?: unknown;
  query?: unknown;
  body?: unknown;
}

type TargetRepos = Pick<Repositories, 'projects' | 'tasks' | 'runs' | 'memory' | 'inbox'> &
  Partial<
    Pick<
      Repositories,
      | 'jobs'
      | 'artifacts'
      | 'skills'
      | 'schedules'
      | 'runbooks'
      | 'chatRequests'
      | 'diagnoses'
      | 'pipelines'
      | 'pipelineRuns'
    >
  >;

const str = (o: unknown, key: string): string | undefined => {
  const v = o && typeof o === 'object' ? (o as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' && v !== '' ? v : undefined;
};

const ofProject = (id: string | null | undefined): AccessTarget =>
  id === undefined ? { kind: 'missing' } : id === null ? { kind: 'global' } : { kind: 'project', id };

/**
 * Resolves the project a request targets from its path (`/projects/:id…`, `/tasks/:id…`, `/runs/:id…`,
 * `/memory/:id`, `/inbox/:id…`, `/jobs/:id…`, `/artifacts/:id…`,
 * `/schedules/:id…`, `/pipelines/:id…`, `/pipeline-runs/:id…`, `/runbooks/:id…`, `/chat-requests/:id…`, `/diagnoses/:id…`, project `/skills/:id`), else from `?project=` or a body `project_id`/`project`.
 */
export function resolveTarget(route: Pick<RouteDef, 'path'>, parts: RequestParts, repos: TargetRepos): AccessTarget {
  const id = str(parts.params, 'id');
  const [, head, param] = route.path.split('/');
  if (id && param === ':id') {
    switch (head) {
      case 'projects':
        return ofProject(repos.projects.resolve(id)?.id);
      case 'tasks':
        return ofProject(repos.tasks.resolve(id)?.project_id);
      case 'runs':
        return ofProject(repos.runs.get(id)?.project_id);
      case 'memory':
        return ofProject(repos.memory.get(id)?.project_id);
      case 'inbox':
      case 'confirmations':
        return ofProject(repos.inbox.get(id)?.project_id);
      case 'jobs':
        return ofProject(repos.jobs?.get(id)?.project_id);
      case 'artifacts':
        return ofProject(repos.artifacts?.get(id)?.project_id);
      case 'schedules':
        return ofProject(repos.schedules?.get(id)?.project_id);
      case 'pipelines': {
        // `:id` is an id or a name (with `?project=`, else the caller's project): a name falls through to the query.
        const pipeline = repos.pipelines?.get(id);
        if (pipeline) return ofProject(pipeline.project_id);
        break;
      }
      case 'pipeline-runs':
        return ofProject(repos.pipelineRuns?.get(id)?.project_id);
      case 'runbooks':
        return ofProject(repos.runbooks?.get(id)?.project_id);
      case 'chat-requests':
        return ofProject(repos.chatRequests?.get(id)?.project_id);
      case 'diagnoses':
        return ofProject(repos.diagnoses?.get(id)?.project_id);
      case 'skills': {
        // Built-in and global skills belong to no project: readable by every controller; the service decides writes.
        if (id.startsWith('builtin:')) return { kind: 'none' };
        const skill = repos.skills?.get(id);
        return skill
          ? skill.project_id
            ? { kind: 'project', id: skill.project_id }
            : { kind: 'none' }
          : ofProject(undefined);
      }
    }
  }
  const ref = str(parts.query, 'project') ?? str(parts.body, 'project_id') ?? str(parts.body, 'project');
  if (ref) return ofProject(repos.projects.resolve(ref)?.id);
  return { kind: 'none' };
}

/** The project a grant is confined to (controller:<project>, run tokens); null = all projects. */
export function projectRestriction(grant: Grant): string | null {
  if (grant.kind === 'run') return grant.project;
  if (grant.kind === 'controller') return grant.project;
  return null;
}

/** Whether the grant's kind is listed in the route's scopes (ignoring project isolation). */
export function scopeAllows(grant: Grant, scopes: RouteDef['scopes']): boolean {
  switch (grant.kind) {
    case 'owner':
      return scopes.includes('owner');
    case 'controller':
      return scopes.includes('controller') || (grant.project === null && scopes.includes('global_controller'));
    case 'run':
      return scopes.includes('run');
    case 'node':
      return scopes.includes('node');
    case 'join':
      return scopes.includes('join');
  }
}

/**
 * Authorises a request (SPEC §12, API.md scope letters). `grant` is null for anonymous callers; `target` is only
 * consulted for project-confined grants. Throws 401/403/404 HttpErrors. `allowAll` (task VM-290) decides whether a
 * controller passes an owner-only route under the `allow_all` preset; returns true when the call passed that way.
 */
export function authorize(
  grant: Grant | null,
  route: Pick<RouteDef, 'scopes'>,
  target: () => AccessTarget,
  opts: {
    invalidToken?: boolean;
    allowAll?: () => boolean;
    /**
     * A config layer's explicit value of the route's capability for the caller (task VM-898): allowed opens the route
     * past its scope, denied refuses it; undefined = the shipped default, which equals the scope.
     */
    permission?: () => { allowed: boolean; entry: PermissionEntry } | undefined;
    /** Whether a layer explicitly lets a project-confined caller reach another project (`projects.*_other`). */
    crossProject?: () => boolean;
    /** `details` of the 403 for an owner-only route (VM-1419: the refused call, see `ownerOnlyDetails`). */
    ownerOnly?: () => JsonObject;
    /** The route's capability (VM-1942): a refusal by scope names it (`needs permission nodes.inspect`). */
    capability?: string;
  } = {},
): boolean {
  if (route.scopes.includes('public')) return false;
  if (!grant) {
    throw new HttpError(
      401,
      'unauthorized',
      opts.invalidToken ? 'invalid or expired API token' : 'authentication required',
    );
  }
  const permission = opts.permission?.();
  // `ask` (VM-899) opens the route like `allow`; the caller then needs the owner's confirmation of the call.
  const asked = permission?.entry.value === 'ask';
  if (permission && !permission.allowed && !asked) throw permissionDenied(permission.entry);
  let viaAllowAll = false;
  if (!permission && !scopeAllows(grant, route.scopes)) {
    viaAllowAll = grant.kind === 'controller' && route.scopes.includes('owner') && (opts.allowAll?.() ?? false);
    if (!viaAllowAll) {
      const owner = route.scopes.includes('owner') ? opts.ownerOnly?.() : undefined;
      const cap = opts.capability;
      // VM-1942: the refusal names the capability the caller's role lacks, so it can be asked for (permissions.<role>).
      const why = [owner ? 'owner only' : null, cap ? `needs permission ${cap}` : null].filter(Boolean).join('; ');
      const details = owner || cap ? { ...owner, ...(cap ? { capability: cap } : {}) } : undefined;
      throw new HttpError(
        403,
        'forbidden',
        `this endpoint is not available to ${grant.kind} tokens${why ? ` (${why})` : ''}`,
        details,
      );
    }
  }
  const own = projectRestriction(grant);
  if (own === null) return viaAllowAll;
  const t = target();
  if (t.kind === 'none') return viaAllowAll;
  if (t.kind === 'missing') throw HttpError.notFound();
  if (t.kind === 'global' || t.id !== own) {
    if (t.kind === 'project' && opts.crossProject?.()) return viaAllowAll;
    throw new HttpError(403, 'forbidden', 'this token is confined to another project');
  }
  return viaAllowAll;
}
