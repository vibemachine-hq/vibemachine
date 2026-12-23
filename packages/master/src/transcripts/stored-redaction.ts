/**
 * The one-time pass of today's redaction over stored transcripts (VM-2280), run by the `gc` job. Its record sits in
 * `data_migrations`, but it is no start-up migration: it needs the vault's values and the transcript files, and would
 * hold up the start. A restored older backup brings a database without the record, so its transcripts get the pass too.
 */
import type Database from 'better-sqlite3';
import type { TranscriptRetentionOptions } from './retention.js';

export const STORED_REDACTION_ID = 'VM-2280-stored-transcripts';

export function storedRedaction(
  sqlite: Database.Database,
  redact: (runId: string) => boolean,
  now: () => number = Date.now,
): NonNullable<TranscriptRetentionOptions['redaction']> {
  return {
    pending: () => !sqlite.prepare('SELECT 1 FROM data_migrations WHERE id = ?').get(STORED_REDACTION_ID),
    redact,
    done: () => {
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO data_migrations (id, title, infrastructure, status, backup, applied_at)
           VALUES (?, ?, 0, 'applied', NULL, ?)`,
        )
        .run(STORED_REDACTION_ID, 'Stored transcripts pass the current redaction once', new Date(now()).toISOString());
    },
  };
}
