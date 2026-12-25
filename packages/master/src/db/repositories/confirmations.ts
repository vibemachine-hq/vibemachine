import type { ConfirmationRequest, ConfirmationResult, ConfirmationState } from '@vibem/shared';
import { and, eq, isNotNull, isNull, ne } from 'drizzle-orm';
import { confirmations } from '../schema.js';
import type { RepoContext } from './context.js';

export interface ConfirmationRow {
  inbox_item_id: string;
  actor: string;
  operation_id: string;
  fingerprint: string;
  created_at: string;
  consumed_at: string | null;
  /** The pending request (task VM-1035); null on rows from before it (the caller repeats the call then). */
  request: ConfirmationRequest | null;
  state: ConfirmationState;
  result: ConfirmationResult | null;
  reason: string | null;
  job_id: string | null;
  finished_at: string | null;
  delivered_at: string | null;
}

type Outcome = Partial<Pick<ConfirmationRow, 'state' | 'result' | 'reason' | 'job_id' | 'finished_at'>>;

/** Owner confirmations of destructive controller calls (SPEC §10, task 147; executed on approval, VM-1035). */
export function confirmationRepository({ db, now }: RepoContext) {
  const get = (inboxItemId: string): ConfirmationRow | undefined =>
    db.select().from(confirmations).where(eq(confirmations.inbox_item_id, inboxItemId)).get() as
      ConfirmationRow | undefined;
  return {
    get,

    /** Stored requests still waiting for the owner (`pending`), for the expiry sweep (VM-1270). */
    pendingRequests(): ConfirmationRow[] {
      return db
        .select()
        .from(confirmations)
        .where(and(eq(confirmations.state, 'pending'), isNotNull(confirmations.request)))
        .all() as ConfirmationRow[];
    },

    /** Stored requests whose execution has started and not ended (`running`). */
    runningRequests(): ConfirmationRow[] {
      return db
        .select()
        .from(confirmations)
        .where(and(eq(confirmations.state, 'running'), isNotNull(confirmations.request)))
        .all() as ConfirmationRow[];
    },

    /** Unconsumed confirmations of this controller for this exact call (newest first). */
    findOpen(actor: string, fingerprint: string): ConfirmationRow[] {
      return (
        db
          .select()
          .from(confirmations)
          .where(
            and(
              eq(confirmations.actor, actor),
              eq(confirmations.fingerprint, fingerprint),
              isNull(confirmations.consumed_at),
            ),
          )
          .all() as ConfirmationRow[]
      ).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    },

    create(
      row: Omit<
        ConfirmationRow,
        | 'created_at'
        | 'consumed_at'
        | 'request'
        | 'state'
        | 'result'
        | 'reason'
        | 'job_id'
        | 'finished_at'
        | 'delivered_at'
      > & { request?: ConfirmationRequest | null },
    ): ConfirmationRow {
      const full: ConfirmationRow = {
        request: null,
        ...row,
        created_at: now(),
        consumed_at: null,
        state: 'pending',
        result: null,
        reason: null,
        job_id: null,
        finished_at: null,
        delivered_at: null,
      };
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

    /** Moves a confirmation out of `from` (one winner: a second approve or a replay finds it moved). */
    transition(inboxItemId: string, from: ConfirmationState, patch: Outcome): ConfirmationRow | undefined {
      const changed = db
        .update(confirmations)
        .set(patch)
        .where(and(eq(confirmations.inbox_item_id, inboxItemId), eq(confirmations.state, from)))
        .run().changes;
      return changed === 1 ? get(inboxItemId) : undefined;
    },

    update(inboxItemId: string, patch: Outcome): ConfirmationRow | undefined {
      db.update(confirmations).set(patch).where(eq(confirmations.inbox_item_id, inboxItemId)).run();
      return get(inboxItemId);
    },

    byJob(jobId: string): ConfirmationRow | undefined {
      return db.select().from(confirmations).where(eq(confirmations.job_id, jobId)).get() as
        ConfirmationRow | undefined;
    },

    /** Final outcomes of this caller it has not seen yet (oldest first). */
    undelivered(actor: string): ConfirmationRow[] {
      return (
        db
          .select()
          .from(confirmations)
          .where(
            and(
              eq(confirmations.actor, actor),
              isNull(confirmations.delivered_at),
              isNotNull(confirmations.request),
              ne(confirmations.state, 'pending'),
              ne(confirmations.state, 'running'),
            ),
          )
          .all() as ConfirmationRow[]
      ).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
    },

    markDelivered(inboxItemId: string): void {
      db.update(confirmations)
        .set({ delivered_at: now() })
        .where(and(eq(confirmations.inbox_item_id, inboxItemId), isNull(confirmations.delivered_at)))
        .run();
    },
  };
}

export type ConfirmationRepository = ReturnType<typeof confirmationRepository>;
