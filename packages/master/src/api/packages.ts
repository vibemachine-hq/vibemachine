import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Principal } from '../auth/routes.js';
import type { ConfigService } from '../config/index.js';
import type { Repositories } from '../db/index.js';
import { addCustomEntry, removeCustomEntry } from '../tools/preinstall.js';
import { ToolListService, type ToolListEditor } from '../tools/list.js';
import { HttpError } from '../errors.js';
import type { PackageRequester, PackageService } from '../packages/service.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

function requester(principal: Principal | null): PackageRequester {
  const actor = actorOf(principal);
  const grant = principal?.grant;
  if (grant?.kind === 'run') return { kind: 'run', run: grant.run, project: grant.project, actor };
  if (grant?.kind === 'controller') return { kind: 'controller', project: grant.project, actor };
  if (grant?.kind === 'owner') return { kind: 'owner', actor };
  throw new HttpError(403, 'forbidden', 'not allowed to request packages');
}

function editor(principal: Principal | null): ToolListEditor {
  const actor = actorOf(principal);
  const grant = principal?.grant;
  if (grant?.kind === 'controller') return { kind: 'controller', project: grant.project, actor };
  if (grant?.kind === 'owner') return { kind: 'owner', actor };
  throw new HttpError(403, 'forbidden', 'not allowed to edit tool lists');
}

/** `/packages` (SPEC §17.32, task 298): package lists (config edits), per-node state, sync and GC jobs. */
export function registerPackageRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Pick<Repositories, 'config' | 'projects'> },
  packages: PackageService,
  config: Pick<ConfigService, 'patchGlobal' | 'patchProject'>,
): void {
  // The tool lists (SPEC §17.32.1, task VM-872): the only lists owners and agents edit.
  const toolLists = new ToolListService({
    repos: deps.repos,
    config,
    assertKnown: (attrs, path) => packages.assertKnown(attrs, path),
    describe: (attrs) => packages.describe(attrs),
  });
  registerRoute(api, routes.getToolList, deps, ({ query }) => toolLists.get(query.project));
  registerRoute(api, routes.editToolList, deps, ({ body, principal }) => toolLists.edit(editor(principal), body));
  registerRoute(api, routes.requestTools, deps, ({ body, principal }) =>
    packages.request(requester(principal), body.attrs, body.project, body.reason),
  );
  // Custom tool catalog entries (task 296) live in config like the package lists.
  registerRoute(api, routes.addCatalogEntry, deps, async ({ body, principal }) => {
    await packages.assertKnown([body.attr]);
    return addCustomEntry(config, deps.repos, body, actorOf(principal));
  });
  registerRoute(api, routes.removeCatalogEntry, deps, ({ params, principal }) =>
    removeCustomEntry(config, deps.repos, params.name, actorOf(principal)),
  );
  registerRoute(api, routes.getPackages, deps, ({ query }) => packages.overview(query.project));
  registerRoute(api, routes.requestPackages, deps, ({ body, principal }) =>
    packages.request(requester(principal), body.attrs, body.project, body.reason),
  );
  registerRoute(api, routes.packageRequestState, deps, ({ query, principal }) =>
    packages.requestState(requester(principal), query.attrs, query.approval, query.project),
  );
  registerRoute(api, routes.searchPackages, deps, ({ query }) => packages.search(query.q, query.limit));
  registerRoute(api, routes.previewNixpkgs, deps, ({ body, principal }) =>
    packages.preview(body.channel, actorOf(principal)),
  );
  registerRoute(api, routes.setNixpkgs, deps, ({ body, principal }) =>
    packages.setRevision(body.revision, actorOf(principal)),
  );
  registerRoute(api, routes.addPackages, deps, ({ body, principal }) =>
    packages.add(body.attrs, body.project, actorOf(principal)),
  );
  registerRoute(api, routes.removePackages, deps, ({ body, principal }) =>
    packages.remove(body.attrs, body.project, actorOf(principal)),
  );
  registerRoute(api, routes.pinPackage, deps, ({ body, principal }) =>
    packages.pin(body.attr, body.revision, actorOf(principal)),
  );
  registerRoute(api, routes.syncPackages, deps, ({ body, principal }) =>
    packages.enqueue('sync', body.node, actorOf(principal)),
  );
  registerRoute(api, routes.gcPackages, deps, ({ body, principal }) =>
    packages.enqueue('gc', body.node, actorOf(principal)),
  );
}
