import type { TaskNote } from '@vibem/shared';
import { count, desc, eq } from 'drizzle-orm';
import { taskNotes } from '../schema.js';
import type { RepoContext } from './context.js';

export type TaskNoteInput = Omit<TaskNote, 'id' | 'created_at'> & { project_id: string };

/** Task notes (task VM-879): append-only — there is no update or delete; notes go with their task (FK cascade). */
export function taskNotesRepository({ db, newId, now }: RepoContext) {
  const columns = {
    id: taskNotes.id,
    task_id: taskNotes.task_id,
    actor: taskNotes.actor,
    run_id: taskNotes.run_id,
    run_mode: taskNotes.run_mode,
    text: taskNotes.text,
    created_at: taskNotes.created_at,
  };
  return {
    append(input: TaskNoteInput): TaskNote {
      const { project_id: _project, ...note } = db
        .insert(taskNotes)
        .values({ ...input, id: newId(), created_at: now() })
        .returning()
        .get();
      return note as TaskNote;
    },

    /** Notes of a task, newest first (ids are ULIDs: same-millisecond notes keep their order); `limit` caps them. */
    list(taskId: string, limit?: number): TaskNote[] {
      const q = db
        .select(columns)
        .from(taskNotes)
        .where(eq(taskNotes.task_id, taskId))
        .orderBy(desc(taskNotes.created_at), desc(taskNotes.id));
      return (limit === undefined ? q.all() : q.limit(limit).all()) as TaskNote[];
    },

    count(taskId: string): number {
      return db.select({ n: count() }).from(taskNotes).where(eq(taskNotes.task_id, taskId)).get()?.n ?? 0;
    },
  };
}

export type TaskNotesRepository = ReturnType<typeof taskNotesRepository>;
