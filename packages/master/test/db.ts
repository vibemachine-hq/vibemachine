import { createMasterDatabase, type MasterDatabase } from '../src/db/index.js';

/** Fake clock: starts at a fixed instant, each call advances by 1 s, so timestamps are distinct and ordered. */
export function fakeClock(start = Date.parse('2026-11-24T10:00:00.000Z')): () => number {
  let t = start - 1000;
  return () => (t += 1000);
}

/**
 * Fresh in-memory master database with migrations applied — a copy of a migrated template made once per worker
 * (VM-1489; tests of the migrations themselves open their own). Close it in `afterEach`. `start` moves the fake clock
 * (e.g. `Date.now()` where code compares stored times with the real clock).
 */
export function memoryDb(start?: number): MasterDatabase {
  return createMasterDatabase({ path: ':memory:', clock: fakeClock(start), template: true });
}
