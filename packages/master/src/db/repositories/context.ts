import { sql } from 'drizzle-orm';
import type { Db } from '../database.js';
import type { IdGenerator } from '../ids.js';

/** What every repository needs: the database, an id generator and a clock (both injectable for tests). */
export interface RepoContext {
  db: Db;
  newId: IdGenerator;
  /** Current time as a UTC ISO string. */
  now: () => string;
}

/** Drops keys whose value is `undefined`, so partial patches only touch the given columns. */
export function defined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** True when the patch sets at least one column. */
export function hasKeys(obj: object): boolean {
  return Object.keys(obj).length > 0;
}

/** `SET version = version + 1` — every update of a mutable entity bumps its concurrency counter (SPEC §17.1). */
export function bump() {
  return { version: sql`version + 1` };
}
