import { ACTIVITY_PAGE, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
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
    const items = deps.repos.events.list({
      ...(projectId ? { project_id: projectId } : {}),
      ...(query.type ? { types: query.type } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.before_seq !== undefined ? { before_seq: query.before_seq } : {}),
      limit: query.limit ?? ACTIVITY_PAGE.default,
    });
    return { items };
  });
}
