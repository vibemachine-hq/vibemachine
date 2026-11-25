import { and, eq, lte } from 'drizzle-orm';
import { idempotencyKeys } from '../schema.js';
import type { RepoContext } from './context.js';

/** How long a stored response is replayed (SPEC §17.2). */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export interface StoredIdempotentResponse {
  fingerprint: string;
  status: number;
  response: unknown;
  expires_at: string;
}

/** Idempotency keys (SPEC §17.2): (principal, key) → the first successful response, for 24 h. */
export function idempotencyRepository({ db, now }: RepoContext) {
  let lastPurge = 0;
  return {
    /** The live (not expired) entry for `principal` + `key`. */
    get(principal: string, key: string): StoredIdempotentResponse | undefined {
      const row = db
        .select()
        .from(idempotencyKeys)
        .where(and(eq(idempotencyKeys.principal, principal), eq(idempotencyKeys.key, key)))
        .get();
      if (!row || row.expires_at <= now()) return undefined;
      return { fingerprint: row.fingerprint, status: row.status, response: row.response, expires_at: row.expires_at };
    },

    /** Stores a response (replacing an expired entry with the same key). */
    put(principal: string, key: string, entry: Omit<StoredIdempotentResponse, 'expires_at'>): void {
      const created_at = now();
      const expires_at = new Date(Date.parse(created_at) + IDEMPOTENCY_TTL_MS).toISOString();
      const values = { principal, key, ...entry, response: entry.response ?? null, created_at, expires_at };
      db.insert(idempotencyKeys)
        .values(values)
        .onConflictDoUpdate({ target: [idempotencyKeys.principal, idempotencyKeys.key], set: values })
        .run();
      // Cleanup rides on writes (at most once a minute) until the jobs system (task 172) schedules it.
      const ts = Date.parse(created_at);
      if (ts - lastPurge >= 60_000) {
        lastPurge = ts;
        this.purgeExpired();
      }
    },

    /** Deletes expired entries; returns how many. */
    purgeExpired(): number {
      return db.delete(idempotencyKeys).where(lte(idempotencyKeys.expires_at, now())).run().changes;
    },
  };
}

export type IdempotencyRepository = ReturnType<typeof idempotencyRepository>;
