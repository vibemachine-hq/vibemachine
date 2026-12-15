/** SPEC §12 owner credentials and login sessions. Hashing happens in the auth service; this layer stores hashes. */
import { and, desc, eq, isNull, lte, ne, sql } from 'drizzle-orm';
import { owner, sessions } from '../schema.js';
import type { RepoContext } from './context.js';

const OWNER_ROW_ID = 1;

export interface OwnerRecord {
  password_hash: string;
  created_at: string;
  updated_at: string;
}

/** The install's setup time and its first succeeded run (VM-1657). */
export interface FirstRunRecord {
  setup_at: string;
  run_id: string | null;
  run_at: string | null;
}

/** The owner password (single row). */
export function ownerRepository({ db, now }: RepoContext) {
  return {
    get(): OwnerRecord | undefined {
      return db
        .select({ password_hash: owner.password_hash, created_at: owner.created_at, updated_at: owner.updated_at })
        .from(owner)
        .where(eq(owner.id, OWNER_ROW_ID))
        .get();
    },

    /** Sets the password only if none is set yet (first-run setup). Returns false when one already exists. */
    initialize(password_hash: string): boolean {
      const ts = now();
      const res = db
        .insert(owner)
        .values({ id: OWNER_ROW_ID, password_hash, created_at: ts, updated_at: ts })
        .onConflictDoNothing()
        .run();
      return res.changes === 1;
    },

    /** Setup time and the first succeeded run, once recorded (VM-1657); undefined before setup. */
    firstRun(): FirstRunRecord | undefined {
      const row = db
        .select({ setup_at: owner.created_at, run_id: owner.first_run_id, run_at: owner.first_run_at })
        .from(owner)
        .where(eq(owner.id, OWNER_ROW_ID))
        .get();
      return row;
    },

    /** Records the first succeeded run once (VM-1657); false when one is recorded already or there is no owner yet. */
    recordFirstRun(runId: string, at: string): boolean {
      const res = db
        .update(owner)
        .set({ first_run_id: runId, first_run_at: at })
        .where(and(eq(owner.id, OWNER_ROW_ID), isNull(owner.first_run_at)))
        .run();
      return res.changes === 1;
    },

    /** Replaces the password hash (password change / reset). */
    setPassword(password_hash: string): void {
      const ts = now();
      db.insert(owner)
        .values({ id: OWNER_ROW_ID, password_hash, created_at: ts, updated_at: ts })
        .onConflictDoUpdate({ target: owner.id, set: { password_hash, updated_at: ts } })
        .run();
    },
  };
}

export interface SessionRecord {
  id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  ip: string | null;
  user_agent: string | null;
}

export interface SessionInput {
  /** SHA-256 of the session secret. */
  hash: string;
  expires_at: string;
  ip?: string | null;
  user_agent?: string | null;
}

const sessionCols = {
  id: sessions.id,
  created_at: sessions.created_at,
  expires_at: sessions.expires_at,
  last_seen_at: sessions.last_seen_at,
  ip: sessions.ip,
  user_agent: sessions.user_agent,
};

/** Owner login sessions, looked up by the hash of the cookie secret. */
export function sessionRepository({ db, newId, now }: RepoContext) {
  const expiry = db
    .select({ expires_at: sessions.expires_at })
    .from(sessions)
    .where(eq(sessions.id, sql.placeholder('id')))
    .prepare();
  return {
    expiresAt(id: string): string | undefined {
      return expiry.get({ id })?.expires_at;
    },

    create(input: SessionInput): SessionRecord {
      const ts = now();
      return db
        .insert(sessions)
        .values({
          id: newId(),
          hash: input.hash,
          created_at: ts,
          expires_at: input.expires_at,
          last_seen_at: ts,
          ip: input.ip ?? null,
          user_agent: input.user_agent ?? null,
        })
        .returning(sessionCols)
        .get();
    },

    findByHash(hash: string): SessionRecord | undefined {
      return db.select(sessionCols).from(sessions).where(eq(sessions.hash, hash)).get();
    },

    /** Records activity (at `seen_at`, default now) and optionally extends the expiry (sliding sessions). */
    touch(id: string, expires_at?: string, seen_at: string = now()): void {
      const set = expires_at ? { last_seen_at: seen_at, expires_at } : { last_seen_at: seen_at };
      db.update(sessions).set(set).where(eq(sessions.id, id)).run();
    },

    delete(id: string): boolean {
      return db.delete(sessions).where(eq(sessions.id, id)).run().changes > 0;
    },

    /** Every session, most recently active first (task 370). */
    list(): SessionRecord[] {
      return db.select(sessionCols).from(sessions).orderBy(desc(sessions.last_seen_at)).all();
    },

    /** Logs out every session but `keepId` (password change, "sign out all others"; task 370). */
    deleteAllExcept(keepId: string | null): number {
      if (keepId === null) return db.delete(sessions).run().changes;
      return db.delete(sessions).where(ne(sessions.id, keepId)).run().changes;
    },

    /** Logs out everywhere (password change). Returns the number of sessions removed. */
    deleteAll(): number {
      return db.delete(sessions).run().changes;
    },

    /** Removes sessions that expired at or before `at` (default now). */
    deleteExpired(at: string = now()): number {
      return db.delete(sessions).where(lte(sessions.expires_at, at)).run().changes;
    },
  };
}

export type OwnerRepository = ReturnType<typeof ownerRepository>;
export type SessionRepository = ReturnType<typeof sessionRepository>;
