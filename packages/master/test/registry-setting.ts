/**
 * Tests set the registry as the owner's layers held it before Settings v2 (`registry.*`: kind, provider, url, namespace,
 * username, secret, pull_secret) and get what the data migration makes of it (VM-1695): the rows and the `registry`
 * role. The stored layer loses the keys again, as the config sweep does at master start.
 */
import type { JsonObject } from '@vibem/shared';
import type { MasterDatabase } from '../src/db/index.js';
import { syncLegacyIntegrations } from '../src/integrations/legacy.js';
import { migrateRegistry } from '../src/integrations/registry-migration.js';

export interface RegistryInput {
  kind: 'builtin' | 'none' | 'gitea' | 'external';
  provider?: string | null;
  url?: string | null;
  namespace?: string | null;
  username?: string | null;
  secret?: string | null;
  pull_secret?: string | null;
}

const without = (doc: JsonObject): JsonObject => {
  const { registry: _r, ...rest } = doc;
  return rest;
};

/**
 * Sets the registry of the platform (no `project`) or of a project (id or slug); answers the role's integration name
 * (null = none).
 */
export function setRegistry(
  db: Pick<MasterDatabase, 'repos' | 'db'>,
  registry: RegistryInput,
  project?: string,
): string | null {
  const full = db as MasterDatabase;
  // The git providers' rows (a Gitea registry is its git row) and the built-in row.
  syncLegacyIntegrations(full);
  if (project) {
    const p = db.repos.projects.resolve(project);
    if (!p) throw new Error(`no project ${project}`);
    const own = { ...(p.config_overrides as JsonObject), registry: registry as unknown as JsonObject };
    db.repos.projects.update(p.id, { config_overrides: own });
    migrateRegistry(full);
    const after = db.repos.projects.get(p.id)!.config_overrides as JsonObject;
    db.repos.projects.update(p.id, { config_overrides: without(after) });
    return roleOf(after);
  }
  const data = (db.repos.config.get()?.data ?? {}) as JsonObject;
  db.repos.config.put({ ...data, registry: registry as unknown as JsonObject });
  migrateRegistry(full);
  const after = (db.repos.config.get()?.data ?? {}) as JsonObject;
  db.repos.config.put(without(after));
  return roleOf(after);
}

function roleOf(doc: JsonObject): string | null {
  const roles = (doc.integrations as { roles?: { registry?: unknown } } | undefined)?.roles;
  return typeof roles?.registry === 'string' ? roles.registry : null;
}
