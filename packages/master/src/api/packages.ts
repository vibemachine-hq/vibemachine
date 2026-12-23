import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { AccessTarget } from '../auth/authorize.js';
import type { Principal } from '../auth/routes.js';
import type { ConfigService } from '../config/index.js';
import type { Repositories } from '../db/index.js';
import { addCustomEntry, removeCustomEntry } from '../tools/preinstall.js';
import { ToolListService, type ToolListEditor } from '../tools/list.js';
import { ToolMigrationService } from '../tools/migrate.js';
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

/**
 * The list a package edit targets (task VM-895): a project controller always edits its own project's list — without
 * `project` it used to fall through to the cluster-wide shared list, which only the owner and the global controller
 * may change. Naming another project is refused by the route guard; the edit takes the project the guard checked
 * (`target`, VM-2228).
 */
function listProject(principal: Principal | null, project: string | undefined, target: AccessTarget) {
  const grant = principal?.grant;
  if (grant?.kind === 'controller' && grant.project !== null) {
    return target.kind === 'project' ? target.id : grant.project;
  }
  return project;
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
  deps: RegisterDeps & { repos: Pick<Repositories, 'config' | 'projects'> & Partial<Pick<Repositories, 'nodes'>> },
  packages: PackageService,
  config: Pick<ConfigService, 'patchGlobal' | 'patchProject'>,
): void {
  // The tool lists (SPEC §17.32.1, task VM-872): the only lists owners and agents edit.
  const toolLists = new ToolListService({
    repos: deps.repos,
    config,
    assertKnown: (attrs, path) => packages.assertKnown(attrs, path),
    describe: (attrs) => packages.describe(attrs),
    onRemoved: (attrs, actor) => packages.dropStalePins(attrs, actor),
  });
  registerRoute(api, routes.getToolList, deps, ({ query }) => toolLists.get(query.project));
  registerRoute(api, routes.editToolList, deps, ({ body, principal }) => toolLists.edit(editor(principal), body));
  const migration = new ToolMigrationService({
    repos: deps.repos,
    config,
    describe: (attrs) => packages.describe(attrs),
  });
  registerRoute(api, routes.migrateTools, deps, ({ body, principal }) =>
    migration.migrate(body.dry_run, actorOf(principal)),
  );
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
  registerRoute(api, routes.getNodePackages, deps, ({ params }) => packages.nodeProfiles(params.id));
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
  registerRoute(api, routes.addPackages, deps, ({ body, principal, target }) =>
    packages.add(body.attrs, listProject(principal, body.project, target), actorOf(principal)),
  );
  registerRoute(api, routes.removePackages, deps, ({ body, principal, target }) =>
    packages.remove(body.attrs, listProject(principal, body.project, target), actorOf(principal)),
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
