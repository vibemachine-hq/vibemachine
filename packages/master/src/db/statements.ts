/**
 * Prepared statements reused by SQL text (VM-3081). drizzle asks the connection for a new statement on every query it
 * builds, and compiling one cost more than running the small lookups of the transcript ingest.
 *
 * Only drizzle gets this client: it switches a statement to raw rows (`raw()`) right before each read that needs it, so
 * a reused statement only has to start in object mode. Code that prepares on the connection itself keeps its own.
 */
import type Database from 'better-sqlite3';
import { boundedSet } from '../bounded-map.js';

/** Statements kept: well above the distinct queries of a busy master, bounded for lists of ids of any length. */
export const STATEMENTS_KEPT = 500;

export function reusingClient(sqlite: Database.Database, max = STATEMENTS_KEPT): Database.Database {
  let kept = new Map<string, Database.Statement>();
  let prepare = sqlite.prepare;
  const reuse = (source: string): Database.Statement => {
    // Query timing wraps `prepare` after the connection opened: statements from before it are not timed.
    if (sqlite.prepare !== prepare) {
      prepare = sqlite.prepare;
      kept = new Map();
    }
    let stmt = kept.get(source);
    // A statement in use (a query inside an SQL function or an open iterator) cannot run again.
    if (stmt?.busy) return sqlite.prepare(source);
    if (stmt?.reader) stmt.raw(false);
    stmt ??= sqlite.prepare(source);
    boundedSet(kept, source, stmt, max);
    return stmt;
  };
  return new Proxy(sqlite, {
    get(target, key) {
      if (key === 'prepare') return reuse;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value.bind(target) as unknown) : value;
    },
  });
}
