/** Messages held for a controller at its usage limit (task VM-645). */
import type { ControllerPendingMessage } from '@vibem/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { controllerPending } from '../schema.js';
import type { RepoContext } from './context.js';

export interface ControllerPendingInput {
  project_id: string;
  text: string;
  actor: string;
  inbox_item_id?: string | null;
  reason: string;
  limited_until: string | null;
  redelivery?: boolean;
  /** Keeps the order of messages taken back from a failed turn (they are older than what came in meanwhile). */
  created_at?: string;
  /** The global controller chat it goes to (VM-2120); null/absent = the main chat. */
  chat_id?: string | null;
  /** The channel it came through (VM-2339). */
  via?: string | null;
}

export type ControllerPendingRow = ControllerPendingMessage & { owner_noted: boolean; via: string | null };

export function controllerPendingRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: ControllerPendingInput): ControllerPendingRow {
      return db
        .insert(controllerPending)
        .values({
          id: newId(),
          project_id: input.project_id,
          text: input.text,
          actor: input.actor,
          inbox_item_id: input.inbox_item_id ?? null,
          reason: input.reason,
          limited_until: input.limited_until,
          redelivery: input.redelivery ?? false,
          owner_noted: false,
          created_at: input.created_at ?? now(),
          chat_id: input.chat_id ?? null,
          via: input.via ?? null,
        })
        .returning()
        .get();
    },

    /**
     * Oldest first. `chat` (VM-2120): only the messages of one global controller chat (null = the main chat); absent =
     * every chat's.
     */
    list(projectId?: string, chat?: string | null): ControllerPendingRow[] {
      const q = db.select().from(controllerPending);
      const where = and(
        projectId ? eq(controllerPending.project_id, projectId) : undefined,
        chat === undefined
          ? undefined
          : chat === null
            ? isNull(controllerPending.chat_id)
            : eq(controllerPending.chat_id, chat),
      );
      return (where ? q.where(where) : q).orderBy(asc(controllerPending.created_at), asc(controllerPending.id)).all();
    },

    /** A newer limit state for every held message of the project. */
    setLimit(projectId: string, limitedUntil: string | null, reason: string): void {
      db.update(controllerPending)
        .set({ limited_until: limitedUntil, reason })
        .where(eq(controllerPending.project_id, projectId))
        .run();
    },

    markOwnerNoted(id: string): void {
      db.update(controllerPending).set({ owner_noted: true }).where(eq(controllerPending.id, id)).run();
    },

    delete(ids: readonly string[]): number {
      if (ids.length === 0) return 0;
      return db
        .delete(controllerPending)
        .where(inArray(controllerPending.id, [...ids]))
        .run().changes;
    },
  };
}
