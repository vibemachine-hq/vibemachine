import { and, asc, eq, isNull } from 'drizzle-orm';
import { integrationRunTokens } from '../schema.js';
import type { RepoContext } from './context.js';

/** A per-run token minted from an integration (task VM-1205): how to revoke it, never the token. */
export type IntegrationRunTokenRow = typeof integrationRunTokens.$inferSelect;

export function integrationRunTokenRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: Pick<IntegrationRunTokenRow, 'integration_id' | 'run_id' | 'token_ref' | 'expires_at'>) {
      return db
        .insert(integrationRunTokens)
        .values({ ...input, id: newId(), created_at: now() })
        .returning()
        .get();
    },

    /** Tokens of a run (oldest first). */
    forRun(runId: string): IntegrationRunTokenRow[] {
      return db
        .select()
        .from(integrationRunTokens)
        .where(eq(integrationRunTokens.run_id, runId))
        .orderBy(asc(integrationRunTokens.created_at), asc(integrationRunTokens.id))
        .all();
    },

    /** Tokens not revoked yet (oldest first). */
    open(): IntegrationRunTokenRow[] {
      return db
        .select()
        .from(integrationRunTokens)
        .where(isNull(integrationRunTokens.revoked_at))
        .orderBy(asc(integrationRunTokens.created_at), asc(integrationRunTokens.id))
        .all();
    },

    markRevoked(id: string, at = now()): void {
      db.update(integrationRunTokens)
        .set({ revoked_at: at, revoke_error: null })
        .where(and(eq(integrationRunTokens.id, id), isNull(integrationRunTokens.revoked_at)))
        .run();
    },

    noteRevokeError(id: string, error: string): void {
      db.update(integrationRunTokens)
        .set({ revoke_error: error.slice(0, 500) })
        .where(eq(integrationRunTokens.id, id))
        .run();
    },
  };
}

export type IntegrationRunTokenRepository = ReturnType<typeof integrationRunTokenRepository>;
