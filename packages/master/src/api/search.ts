import { routes, SEARCH_TYPES, type SearchHit, type SearchType } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import { ftsQuery, ftsTerms } from '../db/repositories/memory.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { registerRoute, type RegisterDeps } from './register.js';
import type { Grant } from '../auth/tokens.js';
import type { PermissionService } from '../auth/permissions.js';
import { runReadScope } from '../runs/read-scope.js';

const TASK_KEY = /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,9}$/;

/** `GET /search` (task 28): typed full-text results over tasks, inbox items, memory and run transcripts, best first. */
export function registerSearchRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'search'> },
): void {
  registerRoute(api, routes.search, deps, ({ query, principal }) => {
    const grant = principal?.grant ?? null;
    const own = grant ? projectRestriction(grant) : null;
    let projectId: string | undefined;
    if (query.project !== undefined) {
      const p = deps.repos.projects.resolve(query.project);
      if (!p) throw HttpError.notFound('project not found');
      if (own !== null && p.id !== own)
        throw new HttpError(403, 'forbidden', 'this token is confined to another project');
      projectId = p.id;
    } else if (own !== null) {
      projectId = own;
    }
    const asked = query.types && query.types.length > 0 ? query.types : [...SEARCH_TYPES];
    const types = searchableTypes(deps.repos, api.permissions, grant, asked);
    if (types.length === 0) return { items: [], counts: {} };
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    if (query.open && query.status !== undefined) {
      throw HttpError.badRequest('open and status both given: use one of them');
    }
    if (query.min_match !== undefined && query.match !== 'any') {
      throw HttpError.badRequest('min_match needs match=any');
    }
    // Any-words mode (task VM-891): the OR of the distinct words, at least about half of them in a hit.
    const terms = query.match === 'any' ? ftsTerms(query.q) : [];
    const any =
      terms.length > 0
        ? { terms, min: Math.min(terms.length, query.min_match ?? Math.max(1, Math.ceil(terms.length / 2))) }
        : undefined;
    const scope = {
      types,
      ...(projectId ? { project_id: projectId } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.open
        ? { task_status: { not_in: ['done', 'cancelled'] }, inbox_status: ['open'] }
        : query.status !== undefined
          ? { task_status: { in: query.status }, inbox_status: query.status }
          : {}),
      ...(any ? { any } : {}),
    };
    const match = any ? any.terms.join(' OR ') : ftsQuery(query.q);
    // A task key finds that task first (keys are not words the tokenizer keeps together).
    let pinned: SearchHit | undefined;
    if (types.includes('task') && TASK_KEY.test(query.q.trim())) {
      const t = deps.repos.tasks.resolve(query.q.trim().toUpperCase());
      if (
        t &&
        (projectId === undefined || t.project_id === projectId) &&
        (!query.since || t.updated_at >= query.since) &&
        (!query.open || !['done', 'cancelled'].includes(t.status)) &&
        (query.status === undefined || query.status.includes(t.status))
      ) {
        pinned = {
          type: 'task' as const,
          id: t.id,
          project_id: t.project_id,
          key: t.key,
          title: t.title,
          status: t.status,
          snippet: t.title,
          rank: 0,
        };
      }
    }
    // Pages (VM-699) cut the same merged list: the pinned task first, then the word hits without it.
    let items: SearchHit[] = match ? deps.repos.search.search(match, { ...scope, limit: offset + limit }) : [];
    if (pinned) {
      const id = pinned.id;
      items = [{ ...pinned, rank: Math.min(0, ...items.map((i) => i.rank)) - 1 }, ...items.filter((i) => i.id !== id)];
    }
    items = items.slice(offset, offset + limit);
    const counts: Partial<Record<SearchType, number>> = match
      ? deps.repos.search.count(match, scope, pinned?.id)
      : Object.fromEntries(types.map((t) => [t, t === 'task' && pinned ? 1 : 0]));
    // Run hits (task VM-9): `<mode> run`, with the run's first task when it has one.
    items = items.map((i) => {
      if (i.type !== 'run') return i;
      const run = deps.repos.runs.get(i.id);
      const task = run?.task_ids[0] ? deps.repos.tasks.get(run.task_ids[0]) : undefined;
      return { ...i, title: `${i.title} run${task ? ` · ${task.key} ${task.title}` : ''}` };
    });
    return { items, counts };
  });
}

/**
 * The result types a caller may search (VM-883): run tokens search their project, but inbox hits only when they see
 * the project inbox (`inbox.read_project`: research, design, chat) and run transcript hits only when they read every
 * run of the project (`runs.read`: research, design, chat), so a search shows nothing a direct read would refuse.
 */
function searchableTypes(
  repos: Pick<Repositories, 'runs'>,
  permissions: PermissionService | undefined,
  grant: Grant | null,
  types: SearchType[],
): SearchType[] {
  if (grant?.kind !== 'run') return types;
  if (!permissions) return types.filter((t) => t === 'task' || t === 'memory');
  const subject = permissions.subjectOf(grant);
  const inbox = subject !== null && permissions.resolve(subject, 'inbox.read_project').value === 'allow';
  let runs = false;
  try {
    runs = runReadScope(repos, permissions, grant).kind === 'all';
  } catch {
    // An explicit deny (or an unapproved ask) of runs.read: no run hits.
  }
  return types.filter((t) => (t === 'inbox' ? inbox : t === 'run' ? runs : true));
}
