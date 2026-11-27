import { and, eq, isNull } from 'drizzle-orm';
import { confirmations } from '../schema.js';
import type { RepoContext } from './context.js';

export interface ConfirmationRow {
  inbox_item_id: string;
  actor: string;
  operation_id: string;
  fingerprint: string;
  created_at: string;
  consumed_at: string | null;
}

/** Owner confirmations of destructive controller calls (SPEC §10, task 147). */
export function confirmationRepository({ db, now }: RepoContext) {
  return {
    get(inboxItemId: string): ConfirmationRow | undefined {
      return db.select().from(confirmations).where(eq(confirmations.inbox_item_id, inboxItemId)).get();
    },

    /** Unconsumed confirmations of this controller for this exact call (newest first). */
    findOpen(actor: string, fingerprint: string): ConfirmationRow[] {
      return db
        .select()
        .from(confirmations)
        .where(
          and(
            eq(confirmations.actor, actor),
            eq(confirmations.fingerprint, fingerprint),
            isNull(confirmations.consumed_at),
          ),
        )
        .all()
        .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    },

    create(row: Omit<ConfirmationRow, 'created_at' | 'consumed_at'>): ConfirmationRow {
      const full = { ...row, created_at: now(), consumed_at: null };
      db.insert(confirmations).values(full).run();
      return full;
    },

    /** Marks a confirmation used; false when it was used already (a concurrent second call). */
    consume(inboxItemId: string): boolean {
      return (
        db
          .update(confirmations)
          .set({ consumed_at: now() })
          .where(and(eq(confirmations.inbox_item_id, inboxItemId), isNull(confirmations.consumed_at)))
          .run().changes === 1
      );
    },
  };
}

export type ConfirmationRepository = ReturnType<typeof confirmationRepository>;
