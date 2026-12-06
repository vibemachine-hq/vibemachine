import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { GitAccountService } from '../projects/index.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/git-account[/reissue]` (task VM-795): the project's machine account and its token state. */
export function registerGitAccountRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'projects'> },
  service: GitAccountService,
): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  registerRoute(api, routes.getGitAccount, deps, ({ params }) => service.get(project(params.id)));
  registerRoute(api, routes.reissueGitAccount, deps, ({ params }) => service.reissue(project(params.id)));
}
