import { and, eq, inArray, lte, notInArray, or } from 'drizzle-orm';
import { gitProxyGrants as grants, runGitEnv, runs } from '../schema.js';
import type { RepoContext } from './context.js';

/** VM-2013. The node's grant has its own expiry and survives run cleanup for salvage. */
export function gitGrantRepository({ db }: RepoContext) {
  const active = db
    .select({ id: runs.id })
    .from(runs)
    .where(inArray(runs.status, ['starting', 'running']));
  return {
    save(row: typeof grants.$inferInsert) {
      db.insert(grants)
        .values(row)
        .onConflictDoUpdate({ target: [grants.session_id, grants.node], set: row })
        .run();
    },
    get(hash: string) {
      return db
        .select()
        .from(grants)
        .where(and(eq(grants.hash, hash), or(eq(grants.node, true), inArray(grants.session_id, active))))
        .get();
    },
    revoke(id: string, node: boolean) {
      db.delete(grants)
        .where(and(eq(grants.session_id, id), eq(grants.node, node)))
        .run();
    },
    prune(now: number) {
      db.delete(grants).where(lte(grants.expires_at, now)).run();
    },
    // Remove leftovers after an interrupted run end. Scripts and terminals have no durable agent grant.
    recover() {
      db.delete(grants)
        .where(and(eq(grants.node, false), notInArray(grants.session_id, active)))
        .run();
      db.delete(runGitEnv).where(notInArray(runGitEnv.run_id, active)).run();
      return db.select().from(runGitEnv).all();
    },
    saveEnv(run_id: string, value_enc: string) {
      db.insert(runGitEnv)
        .values({ run_id, value_enc })
        .onConflictDoUpdate({ target: runGitEnv.run_id, set: { value_enc } })
        .run();
    },
    forgetEnv(id: string) {
      db.delete(runGitEnv).where(eq(runGitEnv.run_id, id)).run();
    },
  };
}
