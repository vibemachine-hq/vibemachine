/**
 * Guards of destructive migrations: a check that runs right before a pending migration is applied and refuses it
 * (the master does not start) with a message naming what is in the way and how to convert it by hand. Nothing is
 * migrated automatically; the owner converts it, deletes the old rows and starts the master again.
 */
import type Database from 'better-sqlite3';

/** Returns null when the migration may run, else why not (the master's start error). */
export type MigrationGuard = (sqlite: Database.Database) => string | null;

function tableExists(sqlite: Database.Database, table: string): boolean {
  return !!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
}

function columnExists(sqlite: Database.Database, table: string, column: string): boolean {
  return (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).some((c) => c.name === column);
}

/** `label` rows of a query (at most 20), empty when its table is missing. */
function names(sqlite: Database.Database, table: string, query: string): string[] {
  if (!tableExists(sqlite, table)) return [];
  return (sqlite.prepare(`${query} LIMIT 20`).all() as { label: string }[]).map((r) => r.label);
}

/**
 * VM-991 (SPEC §17.45.8): environments, deployments, the automation `deploy`/`script` actions and the schedule
 * `deploy` action are removed without a data migration. Refused while any of them (or a secret scoped to an
 * environment, or a custom template that carries environments) exists.
 */
export const dropEnvironmentsGuard: MigrationGuard = (sqlite) => {
  const found: string[] = [];
  const add = (what: string, list: string[]) => {
    if (list.length) found.push(`${what}: ${list.join(', ')}`);
  };
  add(
    'environments',
    names(
      sqlite,
      'environments',
      "SELECT p.slug || '/' || e.name AS label FROM environments e LEFT JOIN projects p ON p.id = e.project_id ORDER BY 1",
    ),
  );
  add('deployments', names(sqlite, 'deployments', 'SELECT id AS label FROM deployments ORDER BY created_at'));
  add(
    'automations with a deploy or script action',
    names(
      sqlite,
      'automations',
      "SELECT name || ' (' || id || ')' AS label FROM automations WHERE json_extract(\"then\", '$.kind') IN ('deploy', 'script') ORDER BY name",
    ),
  );
  add(
    'schedules with a deploy action',
    names(
      sqlite,
      'schedules',
      "SELECT name || ' (' || id || ')' AS label FROM schedules WHERE json_extract(action, '$.kind') = 'deploy' ORDER BY name",
    ),
  );
  if (tableExists(sqlite, 'secrets') && columnExists(sqlite, 'secrets', 'environment_ids')) {
    add(
      'secrets scoped to environments',
      names(
        sqlite,
        'secrets',
        "SELECT name AS label FROM secrets WHERE environment_ids IS NOT NULL AND environment_ids NOT IN ('[]', '') ORDER BY name",
      ),
    );
  }
  add(
    'custom project templates with environments',
    names(
      sqlite,
      'project_templates',
      "SELECT name AS label FROM project_templates WHERE json_array_length(json_extract(bundle, '$.environments')) > 0 ORDER BY name",
    ),
  );
  if (!found.length) return null;
  return (
    'VibeMachine replaced environments and deployments with pipelines (VM-991, SPEC §17.45.8) and does not convert ' +
    `them automatically. This database still has ${found.join('; ')}. Start the previous version, write a pipeline ` +
    'for each deploy (vibem pipeline add -f <file>, SPEC §17.45), then delete the environments, deployments, those ' +
    'automations and schedules, clear the environment scope of those secrets and remove environments from those ' +
    'templates; then start this version again.'
  );
};

/** Guards by migration tag (`drizzle/<tag>.sql`). */
export const MIGRATION_GUARDS: Readonly<Record<string, MigrationGuard>> = {
  '0119_drop_environments': dropEnvironmentsGuard,
};
