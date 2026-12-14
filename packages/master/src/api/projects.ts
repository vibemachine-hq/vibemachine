import { filtersOf, projectCreatorActor, routes, type Project, type ProjectAction } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { controllerPermitted, ownerOrPermitted } from '../auth/allow-all.js';
import { ownerOnlyDetails } from '../auth/owner-only-call.js';
import { projectRestriction } from '../auth/authorize.js';
import { HttpError } from '../errors.js';
import { resolveRepoSecrets, slugify, type ProjectService } from '../projects/index.js';
import type { InlineSecrets } from '../secrets/index.js';
import type { ProjectSecretNeeds } from '../projects/secret-needs.js';
import type { ProjectTrash } from '../projects/trash.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps, type RouteCall } from './register.js';

/** Projects API (API.md "Projects"): list, create by name, show, update, status actions. */
export function registerProjectRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  service: ProjectService,
  trash?: ProjectTrash,
  inline?: InlineSecrets,
  secretNeeds?: Pick<ProjectSecretNeeds, 'missing' | 'holdMessage'>,
): void {
  const load = (ref: string): Project => {
    const project = deps.repos.projects.resolve(ref);
    if (!project) throw HttpError.notFound('project not found');
    return project;
  };

  registerRoute(api, routes.listProjects, deps, ({ principal, query }) => {
    const own = principal ? projectRestriction(principal.grant) : null;
    // The internal project (global controller, task 77) is not one of the owner's projects; `internal=true` lists it
    // too, for screens that name project ids (task 419).
    const all = deps.repos.projects.list();
    // Trashed projects (task 452) only when the status filter asks for them (`filter[status]=deleted`).
    const trashed = JSON.stringify([query.filter?.status]).includes('deleted');
    const items = all.filter((p) => (query.internal === 'true' || !p.internal) && (trashed || p.status !== 'deleted'));
    return pageList(own === null ? items : items.filter((p) => p.id === own), query, principal, {
      filters: filtersOf(routes.listProjects),
      sort: (p) => [p.created_at, p.id],
    });
  });
  registerRoute(api, routes.createProject, deps, ({ body, principal, request }) => {
    // Repo credentials and mirrors send vault secrets to a remote: owner only (tasks 335, 337), or a global controller
    // under allow_all (VM-290; the route itself is global-controller scope).
    const restricted =
      body.git_provider !== undefined ||
      (body.repos ?? []).some((r) => r.credential || r.mirrors !== undefined || r.remote);
    // `projects.create` explicitly allowed opens them too, its deny closes them (VM-917).
    const trusted =
      principal?.grant?.kind !== 'owner' &&
      restricted &&
      ownerOrPermitted(request, 'project created', 'projects.create');
    if (principal?.grant?.kind !== 'owner' && !trusted) {
      for (const r of body.repos ?? []) {
        if (r.credential)
          throw new HttpError(403, 'forbidden', 'only the owner binds a vault secret as repo credential');
        if (r.mirrors !== undefined) throw new HttpError(403, 'forbidden', 'only the owner changes mirror remotes');
      }
      // Git providers are owner-only (decision 59): others get the default.
      if (body.git_provider !== undefined) {
        throw new HttpError(403, 'forbidden', 'only the owner picks the git provider of a project');
      }
    }
    // Pasted credentials become vault secrets named after the project and repo (task VM-68).
    const slug = slugify(body.name);
    const { repos: input, ...rest } = body;
    const repos = input?.map((r) => resolveRepoSecrets(r, { inline, project: slug, actor: actorOf(principal) }));
    return service.create({ ...rest, ...(repos ? { repos } : {}) }, actorOf(principal), { trusted });
  });
  registerRoute(api, routes.getProject, deps, ({ params }) => load(params.id));
  // Missing secrets hold the project's runs (task VM-1517).
  registerRoute(api, routes.getProjectSecretNeeds, deps, ({ params }) => {
    const project = load(params.id);
    if (!secretNeeds) return { missing: [], hold: null };
    return { missing: secretNeeds.missing(project), hold: secretNeeds.holdMessage(project) };
  });
  registerRoute(api, routes.updateProject, deps, ({ params, body, principal, expectVersion }) =>
    service.update(expectVersion(load(params.id)), body, actorOf(principal)),
  );
  registerRoute(api, routes.moveProjectGitProvider, deps, ({ params, body, principal, expectVersion }) =>
    service.moveGitProvider(expectVersion(load(params.id)), body.provider, {
      dryRun: body.dry_run === true,
      actor: actorOf(principal),
    }),
  );

  const action =
    (name: ProjectAction) =>
    ({
      params,
      principal,
      expectVersion,
    }: Pick<RouteCall<typeof routes.pauseProject>, 'params' | 'principal' | 'expectVersion'>) =>
      service.act(expectVersion(load(params.id)), name, actorOf(principal));
  registerRoute(api, routes.promoteProject, deps, ({ params, principal, expectVersion }) =>
    service.promote(expectVersion(load(params.id)), actorOf(principal)),
  );
  registerRoute(api, routes.pauseProject, deps, action('pause'));
  registerRoute(api, routes.resumeProject, deps, action('resume'));
  registerRoute(api, routes.archiveProject, deps, action('archive'));
  registerRoute(api, routes.completeProject, deps, action('done'));

  if (trash) {
    registerRoute(api, routes.getDeletionPlan, deps, ({ params, query }) =>
      trash.plan(
        load(params.id),
        (query.keep_repos ?? '')
          .split(',')
          .map((n) => n.trim())
          .filter(Boolean),
      ),
    );
    registerRoute(
      api,
      routes.deleteProject,
      deps,
      ({ params, body, principal, expectVersion }) =>
        trash.delete(expectVersion(load(params.id)), body, actorOf(principal)),
      {
        // VM-1423: besides the owner (and a controller under allow_all) only the creator of a workshop or an archived
        // project; checked before the owner is asked to confirm. Anything else is owner-only, like the scope's 403.
        validate: ({ params, request }) => {
          const grant = request.principal?.grant;
          if (!grant || grant.kind === 'owner') return;
          const project = load(params.id);
          if (controllerPermitted(request, 'projects.delete_own', project.id)) return;
          const own = projectCreatorActor(project.created_by) === actorOf(request.principal);
          const disposable = project.kind === 'workshop' || project.status === 'archived';
          if (own && disposable) return;
          const why = own
            ? `${project.slug} is a ${project.kind} project, not archived: only the owner trashes it`
            : `${project.slug} was not created by this ${grant.kind}: only the owner trashes it`;
          throw new HttpError(403, 'forbidden', `${why} (owner only)`, {
            ...ownerOnlyDetails(
              routes.deleteProject.operationId,
              request.method,
              request.url,
              request.body,
              request.server.redactor,
            ),
            actor: actorOf(request.principal),
            refused_because: why,
          });
        },
      },
    );
    registerRoute(api, routes.restoreProject, deps, ({ params, principal, expectVersion }) =>
      trash.restore(expectVersion(load(params.id)), actorOf(principal)),
    );
    registerRoute(api, routes.purgeProject, deps, ({ params, principal }) => {
      const res = trash.purge(load(params.id), actorOf(principal));
      const job = deps.repos.jobs?.get(res.job_id);
      if (!job) throw new HttpError(503, 'unavailable', 'jobs are not available');
      return { job_id: res.job_id, job };
    });
  }
}
