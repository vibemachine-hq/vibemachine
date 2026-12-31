/** Chat requests of controller and chat sessions (task VM-994). */
import type { ChatAnswerDelivery, ChatRequest, ChatRequestKind, ChatRequestState } from '@vibem/shared';
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import { chatRequests } from '../schema.js';
import type { RepoContext } from './context.js';

export interface ChatRequestInput {
  project_id: string;
  run_id: string;
  kind: ChatRequestKind;
  spec: Record<string, unknown>;
  created_by: string;
  expires_at: string;
  created_at?: string;
}

export type ChatRequestResolution = Pick<ChatRequest, 'state' | 'answer' | 'summary' | 'resolved_by' | 'delivered_to'>;

const row = (r: typeof chatRequests.$inferSelect): ChatRequest => ({
  ...r,
  kind: r.kind as ChatRequestKind,
  state: r.state as ChatRequestState,
  delivery: r.delivery as ChatAnswerDelivery | null,
  answer: r.answer ?? null,
});

export function chatRequestsRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: ChatRequestInput): ChatRequest {
      return row(
        db
          .insert(chatRequests)
          .values({
            id: newId(),
            ...input,
            state: 'pending',
            answer: null,
            summary: null,
            resolved_by: null,
            delivered_to: null,
            created_at: input.created_at ?? now(),
            resolved_at: null,
          })
          .returning()
          .get(),
      );
    },

    get(id: string): ChatRequest | undefined {
      const r = db.select().from(chatRequests).where(eq(chatRequests.id, id)).get();
      return r ? row(r) : undefined;
    },

    /** Oldest first; optionally only some states. */
    listByRun(runId: string, states?: readonly ChatRequestState[]): ChatRequest[] {
      const byRun = eq(chatRequests.run_id, runId);
      return db
        .select()
        .from(chatRequests)
        .where(states?.length ? and(byRun, inArray(chatRequests.state, [...states])) : byRun)
        .orderBy(asc(chatRequests.created_at), asc(chatRequests.id))
        .all()
        .map(row);
    },

    /** Pending requests of one kind, oldest first (VM-1001: the progress cards a finished job or run answers). */
    listPending(kind: ChatRequestKind): ChatRequest[] {
      return db
        .select()
        .from(chatRequests)
        .where(and(eq(chatRequests.state, 'pending'), eq(chatRequests.kind, kind)))
        .orderBy(asc(chatRequests.created_at), asc(chatRequests.id))
        .all()
        .map(row);
    },

    /**
     * What the master resolved itself (a fired or expired follow-up, a finished progress card) and could not deliver
     * to its session, oldest first (VM-2226).
     */
    listUndelivered(): ChatRequest[] {
      return db
        .select()
        .from(chatRequests)
        .where(
          and(
            isNull(chatRequests.delivered_to),
            eq(chatRequests.resolved_by, 'system'),
            or(
              and(eq(chatRequests.kind, 'follow_up'), inArray(chatRequests.state, ['answered', 'expired'])),
              and(eq(chatRequests.kind, 'progress'), eq(chatRequests.state, 'answered')),
            ),
          ),
        )
        .orderBy(asc(chatRequests.resolved_at), asc(chatRequests.id))
        .all()
        .map(row);
    },

    /**
     * Back to pending with a new spec (VM-1001: a retried progress card follows the retried job or the new run); only
     * from answered, so a concurrent retry loses.
     */
    reopen(id: string, spec: Record<string, unknown>): ChatRequest | undefined {
      const r = db
        .update(chatRequests)
        .set({ spec, state: 'pending', answer: null, summary: null, resolved_by: null, resolved_at: null })
        .where(and(eq(chatRequests.id, id), eq(chatRequests.state, 'answered')))
        .returning()
        .get();
      return r ? row(r) : undefined;
    },

    /** Replaces the spec of a pending request (VM-1005: a login card's started session); only while pending. */
    updateSpec(id: string, spec: Record<string, unknown>): ChatRequest | undefined {
      const r = db
        .update(chatRequests)
        .set({ spec })
        .where(and(eq(chatRequests.id, id), eq(chatRequests.state, 'pending')))
        .returning()
        .get();
      return r ? row(r) : undefined;
    },

    /** Resolves a pending request; undefined when it is no longer pending (a concurrent answer won). */
    resolve(id: string, res: ChatRequestResolution): ChatRequest | undefined {
      const r = db
        .update(chatRequests)
        .set({ ...res, resolved_at: now() })
        .where(and(eq(chatRequests.id, id), eq(chatRequests.state, 'pending')))
        .returning()
        .get();
      return r ? row(r) : undefined;
    },

    /** Replaces the answer and summary of an answered request (VM-999: a plan's per-item results). */
    updateAnswer(id: string, answer: Record<string, unknown>, summary: string): ChatRequest | undefined {
      const r = db
        .update(chatRequests)
        .set({ answer, summary })
        .where(and(eq(chatRequests.id, id), eq(chatRequests.state, 'answered')))
        .returning()
        .get();
      return r ? row(r) : undefined;
    },

    /** Records where an answer went once it was delivered after the request was resolved (VM-998 applied actions). */
    delivered(id: string, to: string): ChatRequest | undefined {
      const r = db.update(chatRequests).set({ delivered_to: to }).where(eq(chatRequests.id, id)).returning().get();
      return r ? row(r) : undefined;
    },
  };
}
