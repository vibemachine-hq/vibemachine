import type { Followup, FollowupStatus } from '@vibem/shared';
import { and, asc, eq } from 'drizzle-orm';
import { followups } from '../schema.js';
import type { RepoContext } from './context.js';

export type FollowupInput = Omit<Followup, 'id' | 'created_at' | 'fired_at' | 'status' | 'pipeline_id'> &
  Partial<Pick<Followup, 'pipeline_id'>>;

/** Deferred follow-ups (task VM-887): a trigger per backlog task; they go with their task (FK cascade). */
export function followupRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: FollowupInput): Followup {
      return db
        .insert(followups)
        .values({ ...input, id: newId(), status: 'waiting', created_at: now(), fired_at: null })
        .returning()
        .get() as Followup;
    },

    get(id: string): Followup | undefined {
      return db.select().from(followups).where(eq(followups.id, id)).get() as Followup | undefined;
    },

    /** Oldest first; `status` and `project_id` filter. */
    list(filter: { project_id?: string; status?: FollowupStatus; task_id?: string } = {}): Followup[] {
      return db
        .select()
        .from(followups)
        .where(
          and(
            filter.project_id ? eq(followups.project_id, filter.project_id) : undefined,
            filter.status ? eq(followups.status, filter.status) : undefined,
            filter.task_id ? eq(followups.task_id, filter.task_id) : undefined,
          ),
        )
        .orderBy(asc(followups.created_at), asc(followups.id))
        .all() as Followup[];
    },

    /** Marks a waiting follow-up fired (or cancelled); undefined when it was not waiting any more. */
    settle(id: string, status: Exclude<FollowupStatus, 'waiting'>): Followup | undefined {
      return db
        .update(followups)
        .set({ status, fired_at: now() })
        .where(and(eq(followups.id, id), eq(followups.status, 'waiting')))
        .returning()
        .get() as Followup | undefined;
    },
  };
}

export type FollowupRepository = ReturnType<typeof followupRepository>;
