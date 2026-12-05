/**
 * `GET /projects/:id/git-links` and `POST /projects/:id/git/sync` (SPEC §17.13, task VM-21): the pull requests
 * VibeMachine opened and the issues it synced, and a sync pass on demand (the timer runs every `git.poll_minutes`).
 */
import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { ProviderSync } from '../git/provider-sync.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

export function registerGitLinkRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  opts: { repos: Pick<Repositories, 'projects' | 'gitLinks'>; sync?: ProviderSync },
): void {
  const project = (ref: string) => {
    const p = opts.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  registerRoute(api, routes.listGitLinks, deps, ({ params, query, principal }) =>
    pageList(opts.repos.gitLinks.list({ project_id: project(params.id).id }), query, principal, {
      filters: filtersOf(routes.listGitLinks),
      sort: (l) => [l.created_at, l.id],
      order: 'desc',
    }),
  );
  registerRoute(api, routes.syncGitLinks, deps, async ({ params }) => {
    const p = project(params.id);
    if (!opts.sync) throw new HttpError(409, 'conflict', 'git provider sync is not available on this master');
    return opts.sync.syncProject(p.id);
  });
}
