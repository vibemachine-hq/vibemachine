import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { DbMaintenance } from '../dbmaint/service.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/**
 * `/admin/db/*` (task VM-461, SPEC §15 "Database maintenance"): owner only, opened to the global controller by danger
 * mode (tag `database`, never by `allow_all`); a controller's SQL write needs the owner's confirmation (route flag
 * `destructive`).
 */
export function registerDbMaintenanceRoutes(api: FastifyInstance, deps: RegisterDeps, db: DbMaintenance): void {
  registerRoute(api, routes.getDbBackups, deps, () => db.backups());
  registerRoute(api, routes.createDbBackup, deps, ({ body, principal }) =>
    db.backup(actorOf(principal), body?.reason || 'manual'),
  );
  registerRoute(api, routes.getDbMaintenanceLast, deps, () => db.last());
  registerRoute(api, routes.getDbIntegrity, deps, () => db.integrity());
  registerRoute(api, routes.getDbMigrations, deps, () => db.migrations());
  registerRoute(api, routes.applyDbMigrations, deps, ({ principal }) => db.applyMigrations(actorOf(principal)));
  registerRoute(api, routes.setDbNodeStatus, deps, ({ params, body, principal }) =>
    db.setNodeStatus(params.id, body.status, body.reason, actorOf(principal)),
  );
  registerRoute(api, routes.scanDbSecrets, deps, ({ principal }) => db.scanSecrets(actorOf(principal)));
  registerRoute(api, routes.runDbSql, deps, ({ body, principal }) => db.sql(body, actorOf(principal)), {
    // A statement that never runs (a PRAGMA setting, ATTACH, a credential table, …) must not ask the owner first.
    validate: ({ body, principal }) => void db.check(body.statement, actorOf(principal)),
  });
}
