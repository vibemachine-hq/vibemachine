import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { controllerPermitted, ownerOrPermitted } from '../auth/allow-all.js';
import { HttpError } from '../errors.js';
import type { Repositories } from '../db/index.js';
import { enqueueMirrorPush, knownHostView, type DeployKeys, type KnownHosts } from '../git/index.js';
import type { JobService } from '../jobs/index.js';
import { repoSecretNames, resolveRepoSecrets, type RepoService } from '../projects/index.js';
import type { InlineSecrets } from '../secrets/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/repos[/:repo]` (SPEC §4.2, API.md "Projects"); `:repo` is the repo name or ULID. */
export function registerRepoRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  service: RepoService,
  jobs?: Pick<JobService, 'enqueue'>,
  ssh?: { deployKeys?: DeployKeys; knownHosts?: KnownHosts; repos: Pick<Repositories, 'knownHosts'> },
  inline?: InlineSecrets,
): void {
  // Mirrors are push targets outside the provider and a repo's credential/remote decide where the node sends a vault
  // secret or a push token: only the owner sets them (tasks 335, 337), or a controller `repos.edit` is explicitly
  // allowed to (VM-917; the allow_all preset, VM-290/VM-1928).
  // Clearing a credential stays open to controllers.
  const ownerOnly = (
    body: { mirrors?: unknown; credential?: unknown; remote?: string },
    request: FastifyRequest,
    update: boolean,
  ) => {
    const restricted = body.mirrors !== undefined || Boolean(body.credential) || (update && body.remote !== undefined);
    // `repos.edit` explicitly allowed opens them too, its deny closes them (VM-917).
    if (!restricted || ownerOrPermitted(request, update ? 'repo updated' : 'repo added', 'repos.edit')) return;
    if (body.mirrors !== undefined) throw new HttpError(403, 'forbidden', 'only the owner changes mirror remotes');
    if (body.credential)
      throw new HttpError(403, 'forbidden', 'only the owner binds a vault secret as repo credential');
    if (update && body.remote !== undefined) {
      throw new HttpError(403, 'forbidden', 'only the owner changes the remote of an existing repo');
    }
  };
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  // Workspace repo first, then by name (the order of the repository).
  registerRoute(api, routes.listRepos, deps, ({ params, query, principal }) => {
    const items = service.list(project(params.id));
    return pageList(items, query, principal, {
      filters: filtersOf(routes.listRepos),
      sort: (r) => [r.role === 'workspace' ? 0 : 1, r.name.toLowerCase(), r.id],
    });
  });
  registerRoute(api, routes.createRepo, deps, ({ params, body, principal, request }) => {
    ownerOnly(body, request, false);
    const p = project(params.id);
    const actor = actorOf(principal);
    // A provider remote is the owner's, or a controller's `repos.edit` explicitly allows (the allow_all preset, VM-290;
    // audited when it matters).
    const trusted =
      controllerPermitted(request, 'repos.edit', p.id) &&
      Boolean(body.remote) &&
      ownerOrPermitted(request, 'repo added', 'repos.edit', p.id);
    return service.create(p, resolveRepoSecrets(body, { inline, project: p.slug, actor }), actor, trusted);
  });
  registerRoute(api, routes.getRepo, deps, ({ params }) => service.load(project(params.id), params.repo));
  registerRoute(api, routes.updateRepo, deps, ({ params, body, principal, request, expectVersion }) => {
    ownerOnly(body, request, true);
    const p = project(params.id);
    const current = expectVersion(service.load(p, params.repo));
    const actor = actorOf(principal);
    const trusted = controllerPermitted(request, 'repos.edit', p.id);
    return service.update(
      p,
      current,
      resolveRepoSecrets(body, { inline, project: p.slug, current, actor }),
      actor,
      trusted,
    );
  });
  registerRoute(api, routes.createRepoPushToken, deps, ({ params }) => {
    const p = project(params.id);
    return service.pushToken(p, service.load(p, params.repo));
  });
  registerRoute(api, routes.deleteRepoPushToken, deps, ({ params, query }) => {
    const p = project(params.id);
    return service.revokePushToken(p, service.load(p, params.repo), query.merge);
  });
  registerRoute(api, routes.pushRepoMirror, deps, ({ params, body }) => {
    if (!jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const repo = service.load(project(params.id), params.repo);
    const mirror = repo.mirrors.find((m) => m.name.toLowerCase() === params.mirror.toLowerCase());
    if (!mirror) throw HttpError.notFound(`repo ${repo.name} has no mirror ${params.mirror}`);
    const { job } = enqueueMirrorPush(jobs, repo, mirror, body.branch ?? repo.merge_to, 'owner', {
      ...(body.reset_from ? { reset_from: body.reset_from } : {}),
    });
    return { job_id: job.id, job };
  });
  registerRoute(api, routes.deleteRepo, deps, ({ params, query, principal, expectVersion }) => {
    const p = project(params.id);
    const repo = expectVersion(service.load(p, params.repo));
    const actor = actorOf(principal);
    service.delete(p, repo, actor);
    // Its credentials created from pasted values, now unused: reported, deleted on request by the owner (VM-68).
    const unused = inline?.unused(repoSecretNames(repo)) ?? [];
    const deleted =
      query.delete_secret === true && principal?.grant?.kind === 'owner' && unused.length
        ? inline!.deleteUnused(unused, actor)
        : [];
    return { ok: true as const, unused_secrets: unused.filter((n) => !deleted.includes(n)), deleted_secrets: deleted };
  });

  // SSH deploy keys and pinned host keys (task 323).
  const keys = () => {
    if (!ssh?.deployKeys) throw new HttpError(503, 'unavailable', 'the secrets vault is not available');
    return ssh.deployKeys;
  };
  registerRoute(api, routes.getDeployKey, deps, ({ params }) => keys().ensure(project(params.id)));
  registerRoute(api, routes.rotateDeployKey, deps, ({ params }) => keys().rotate(project(params.id)));
  registerRoute(api, routes.listKnownHosts, deps, ({ query, principal }) =>
    pageList((ssh?.repos.knownHosts.list() ?? []).map(knownHostView), query, principal, {
      filters: filtersOf(routes.listKnownHosts),
      sort: (h) => [h.host],
    }),
  );
  registerRoute(api, routes.acceptKnownHost, deps, ({ params }) => {
    const row = ssh?.repos.knownHosts.get(params.host);
    if (!row) throw HttpError.notFound(`host ${params.host} is not pinned`);
    const accepted = ssh?.knownHosts?.accept(params.host);
    if (!accepted) throw HttpError.conflict(`host ${params.host} has no pending key change`);
    return knownHostView(accepted);
  });
  registerRoute(api, routes.deleteKnownHost, deps, ({ params }) => {
    if (!ssh?.repos.knownHosts.delete(params.host)) throw HttpError.notFound(`host ${params.host} is not pinned`);
    return { ok: true as const };
  });
}
