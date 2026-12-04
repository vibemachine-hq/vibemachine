import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { decodeCursor, defaultLimit, encodeCursor } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/**
 * `GET /activity` (SPEC §11, API.md "Inbox, activity"): the activity / audit log, newest first. Owner and global
 * controllers see everything; a project controller only its project's entries (the guard rejects `?project=` of
 * another project with 403).
 */
export function registerActivityRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'events'> },
): void {
  registerRoute(api, routes.listActivity, deps, ({ query, principal }) => {
    let projectId: string | undefined;
    if (query.project) {
      const project = deps.repos.projects.resolve(query.project);
      if (!project) throw HttpError.notFound('project not found');
      projectId = project.id;
    }
    const own = principal ? projectRestriction(principal.grant) : null;
    if (own !== null) projectId = own;
    // Paged in the database, newest first: the cursor is the last seq (`before_seq` is the older spelling).
    const cursorSeq = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 1)[0];
    if (cursorSeq !== undefined && typeof cursorSeq !== 'number')
      throw new HttpError(400, 'validation_failed', 'invalid cursor');
    const beforeSeq = cursorSeq ?? query.before_seq;
    const limit = query.limit ?? defaultLimit(principal);
    const items = deps.repos.events.list({
      ...(projectId ? { project_id: projectId } : {}),
      ...(query.type ? { types: query.type } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.until ? { until: query.until } : {}),
      ...(query.actor ? { actor: query.actor } : {}),
      ...(query.run ? { run_id: query.run } : {}),
      ...(beforeSeq !== undefined ? { before_seq: beforeSeq } : {}),
      limit: limit + 1,
      // Job progress ticks are live state (the Jobs page), not history: one backup must not fill the feed (VM-383).
      without_progress: true,
    });
    const page = items.slice(0, limit);
    const last = page.at(-1);
    return { items: page, next_cursor: items.length > limit && last ? encodeCursor([last.seq]) : null };
  });
}
