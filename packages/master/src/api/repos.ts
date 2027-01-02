import { filtersOf, repoSshKeyName, routes, type Repo } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { controllerPermitted, ownerOrPermitted } from '../auth/allow-all.js';
import { HttpError } from '../errors.js';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import { enqueueMirrorPush, knownHostView, lineFingerprint, type DeployKeys, type KnownHosts } from '../git/index.js';
import { testRepoAccess, type RepoAccessDeps } from '../git/repo-access.js';
import { sshRemote } from '../git/ssh.js';
import type { JobService } from '../jobs/index.js';
import { RepoSettingsService, repoSecretNames, resolveRepoSecrets, type RepoService } from '../projects/index.js';
import type { InlineSecrets, SecretVault } from '../secrets/index.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/projects/:id/repos[/:repo]` (SPEC §4.2, API.md "Projects"); `:repo` is the repo name or ULID. */
export function registerRepoRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  service: RepoService,
  jobs?: Pick<JobService, 'enqueue'>,
  ssh?: {
    deployKeys?: DeployKeys;
    knownHosts?: KnownHosts;
    repos: Pick<Repositories, 'knownHosts'>;
    /** "Test access" (VM-2176); without it the route answers 503. */
    access?: RepoAccessDeps;
  },
  inline?: InlineSecrets,
  events?: Pick<EventBus, 'publish'>,
  vault?: SecretVault,
): void {
  const settings = new RepoSettingsService({
    git: (repo) => service.providerOf(repo),
    ...(events ? { events } : {}),
    ...(vault ? { vault } : {}),
  });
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
  /**
   * An ssh remote without its own key (VM-2176): runs and merges use the project deploy key, which the remote must
   * know. A controller cannot set a key (owner only): the warning says how to ask the owner for one.
   */
  const withSshKeyWarning = (repo: Repo, slug: string, owner: boolean): Repo => {
    if (!sshRemote(repo.remote) || repo.credential) return repo;
    const name = repoSshKeyName(slug, repo.name);
    const message = owner
      ? `no SSH key set: runs and merges use the project deploy key (vibem git key show), and fail to clone until it ` +
        `is added on the remote; or set a key of its own: vibem repo set ${repo.name} --project ${slug} --generate-key`
      : `no SSH key set: runs and merges use the project deploy key and fail to clone until the remote knows it. Ask ` +
        `the owner for a key: vibem chat request secret '{"name":"${name}","type":"ssh_private_key","scope":"global",` +
        `"public_key_hint":"deploy key (write access) of ${repo.remote}"}', then vibem repo set ${repo.name} --project ${slug} ` +
        `--credential ${name} (owner only: offered to the owner in the chat)`;
    return { ...repo, warnings: [...(repo.warnings ?? []), { code: 'ssh_key_missing', message }] };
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
  registerRoute(api, routes.createRepo, deps, async ({ params, body, principal, request }) => {
    ownerOnly(body, request, false);
    const p = project(params.id);
    const actor = actorOf(principal);
    // A provider remote is the owner's, or a controller's `repos.edit` explicitly allows (the allow_all preset, VM-290;
    // audited when it matters).
    const trusted =
      controllerPermitted(request, 'repos.edit', p.id) &&
      Boolean(body.remote) &&
      ownerOrPermitted(request, 'repo added', 'repos.edit', p.id);
    const created = await service.create(
      p,
      resolveRepoSecrets(body, { inline, project: p.slug, actor }),
      actor,
      trusted,
    );
    return withSshKeyWarning(created, p.slug, principal?.grant?.kind === 'owner');
  });
  registerRoute(api, routes.getRepo, deps, ({ params }) => service.load(project(params.id), params.repo));
  registerRoute(api, routes.updateRepo, deps, async ({ params, body, principal, request, expectVersion }) => {
    ownerOnly(body, request, true);
    const p = project(params.id);
    const current = expectVersion(service.load(p, params.repo));
    const actor = actorOf(principal);
    const trusted = controllerPermitted(request, 'repos.edit', p.id);
    const updated = await service.update(
      p,
      current,
      resolveRepoSecrets(body, { inline, project: p.slug, current, actor }),
      actor,
      trusted,
    );
    // Only when this change made it an ssh remote without a key (a new ssh URL, or the key removed).
    const touched = body.remote !== undefined || body.credential === null;
    return touched ? withSshKeyWarning(updated, p.slug, principal?.grant?.kind === 'owner') : updated;
  });
  registerRoute(api, routes.getRepoSettings, deps, ({ params }) =>
    settings.read(service.load(project(params.id), params.repo)),
  );
  registerRoute(api, routes.changeRepoSettings, deps, ({ params, body, principal }) => {
    const p = project(params.id);
    return settings.change(p, service.load(p, params.repo), body.settings, {
      dryRun: body.dry_run,
      actor: actorOf(principal),
    });
  });
  registerRoute(api, routes.testRepoAccess, deps, ({ params, body, principal }) => {
    if (!ssh?.access) throw new HttpError(503, 'unavailable', 'repo access tests are not available on this master');
    const repo = service.load(project(params.id), params.repo);
    return testRepoAccess(repo, body ?? {}, ssh.access, actorOf(principal));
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
  registerRoute(api, routes.acceptKnownHost, deps, ({ params, body }) => {
    const row = ssh?.repos.knownHosts.get(params.host);
    if (!row) throw HttpError.notFound(`host ${params.host} is not pinned`);
    const accepted = ssh?.knownHosts?.accept(params.host, body?.fingerprints);
    if (!accepted) throw HttpError.conflict(`host ${params.host} has no pending key change`);
    if (accepted === 'mismatch') {
      throw HttpError.conflict(`the pending key of ${params.host} has another fingerprint; check it again`, {
        reason: 'fingerprint_mismatch',
        pending_fingerprints: row.pending_keys?.map(lineFingerprint) ?? [],
      });
    }
    return knownHostView(accepted);
  });
  registerRoute(api, routes.deleteKnownHost, deps, ({ params }) => {
    if (!ssh?.repos.knownHosts.delete(params.host)) throw HttpError.notFound(`host ${params.host} is not pinned`);
    return { ok: true as const };
  });
}
