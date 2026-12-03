import Database from 'better-sqlite3';

/**
 * Tables a copy of the database leaves out (task VM-325): short-lived state that may hold secrets outside the vault
 * and is worthless after a restore — the stored responses of `Idempotency-Key` replays (24 h).
 */
export const SCRUBBED_TABLES = ['idempotency_keys'] as const;

/**
 * Empties {@link SCRUBBED_TABLES} in a database copy (a backup, a repair copy) and vacuums it, so the deleted rows do
 * not linger in free pages. Missing tables (an old schema) are skipped.
 */
export function scrubDatabaseCopy(file: string): void {
  const db = new Database(file);
  try {
    db.pragma('secure_delete = ON');
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
        (r) => r.name,
      ),
    );
    for (const table of SCRUBBED_TABLES) if (tables.has(table)) db.prepare(`DELETE FROM ${table}`).run();
    db.exec('VACUUM');
  } finally {
    db.close();
  }
}
