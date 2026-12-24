/** Copies of the live database: complete under their name, or not there at all (VM-2466). */
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type Database from 'better-sqlite3';

/** Prefix of a copy still being written: no list of copies matches it. */
export const PARTIAL_COPY_PREFIX = '.dbcopy-';

/**
 * A consistent copy (`VACUUM INTO`, safe next to running writers) at `target`. It is written and prepared (`finish`)
 * under a temporary name next to it and renamed when complete; a failure (full disk, damaged database) removes it.
 * What a killed master left of an earlier try is removed first.
 */
export function copyDatabase(sqlite: Database.Database, target: string, finish: (file: string) => void): void {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clean = () => {
    // With the journal files SQLite puts next to it.
    for (const f of readdirSync(dir)) if (f.startsWith(PARTIAL_COPY_PREFIX)) rmSync(join(dir, f), { force: true });
  };
  clean();
  const partial = join(dir, `${PARTIAL_COPY_PREFIX}${basename(target)}`);
  try {
    sqlite.prepare('VACUUM INTO ?').run(partial);
    finish(partial);
    renameSync(partial, target);
  } catch (err) {
    try {
      clean();
    } catch {
      // the copy's own error says more; the next copy cleans up
    }
    throw err;
  }
}
