import { sql } from 'drizzle-orm';
import type { Db } from '../database.js';
import type { IdGenerator } from '../ids.js';

/** What every repository needs: the database, an id generator and a clock (both injectable for tests). */
export interface RepoContext {
  db: Db;
  newId: IdGenerator;
  /** Current time as a UTC ISO string. */
  now: () => string;
  /** Who is making the change (entity history, SPEC §17.18); default `system`. */
  actor?: () => string;
  /** Records an entity version (set by `createRepositories`; absent in isolated repository tests). */
  history?: HistoryRecorder;
}

export type HistoryRecorder = (input: {
  entity: 'task' | 'project' | 'milestone' | 'config' | 'skill' | 'pipeline';
  entity_id: string;
  project_id?: string | null;
  version: number;
  op: 'create' | 'update' | 'delete';
  data: object;
  reason?: string;
}) => void;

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

/**
 * A query prepared at its first use and kept (VM-3081). Not when the repositories are built: they also open databases
 * whose migrations are not applied yet.
 */
export function prepared<T>(prepare: () => T): () => T {
  let query: T | undefined;
  return () => (query ??= prepare());
}
