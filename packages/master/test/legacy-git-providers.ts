/**
 * Git provider records as a database from before VM-3179 holds them: `git_providers`, set aside by the SQL migration
 * 0189 as `legacy_git_providers` until the data migration `VM-3179-git-hosts` converts it.
 */
import type { MasterDatabase } from '../src/db/index.js';
import type { LegacyGitProvider } from '../src/integrations/git-hosts-migration.js';

export function seedGitProviders(
  db: Pick<MasterDatabase, 'sqlite'>,
  records: readonly (Pick<LegacyGitProvider, 'name' | 'kind'> & Partial<LegacyGitProvider>)[],
): void {
  const at = '2026-12-01T00:00:00.000Z';
  const insert = db.sqlite.prepare(
    'INSERT INTO legacy_git_providers (name, kind, url, owner, token_secret, is_default, env, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const r of records) {
    insert.run(
      r.name,
      r.kind,
      r.url ?? null,
      r.owner ?? null,
      r.token_secret ?? null,
      r.is_default ? 1 : 0,
      r.env ? 1 : 0,
      at,
      at,
    );
  }
}
