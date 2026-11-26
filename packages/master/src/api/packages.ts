import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { PackageService } from '../packages/service.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/packages` (SPEC §17.32, task 298): package lists (config edits), per-node state, sync and GC jobs. */
export function registerPackageRoutes(api: FastifyInstance, deps: RegisterDeps, packages: PackageService): void {
  registerRoute(api, routes.getPackages, deps, ({ query }) => packages.overview(query.project));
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
