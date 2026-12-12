/** The flaky-test registry (task VM-1669): one row per test of a project (file + name). */
import { and, desc, eq } from 'drizzle-orm';
import { flakyTests } from '../schema.js';
import type { RepoContext } from './context.js';

export type FlakyTestRow = typeof flakyTests.$inferSelect;

export function flakyTestRepository({ db, newId, now }: RepoContext) {
  return {
    get(id: string): FlakyTestRow | undefined {
      return db.select().from(flakyTests).where(eq(flakyTests.id, id)).get();
    },

    find(projectId: string, file: string, name: string): FlakyTestRow | undefined {
      return db
        .select()
        .from(flakyTests)
        .where(and(eq(flakyTests.project_id, projectId), eq(flakyTests.file, file), eq(flakyTests.name, name)))
        .get();
    },

    /** The project's records, most recently seen first; `quarantined` filters. */
    list(projectId: string, opts: { quarantined?: boolean } = {}): FlakyTestRow[] {
      const where =
        opts.quarantined === undefined
          ? eq(flakyTests.project_id, projectId)
          : and(eq(flakyTests.project_id, projectId), eq(flakyTests.quarantined, opts.quarantined));
      return db.select().from(flakyTests).where(where).orderBy(desc(flakyTests.last_seen_at)).all();
    },

    /** Records linked to a task (any project). */
    byTask(taskId: string): FlakyTestRow[] {
      return db.select().from(flakyTests).where(eq(flakyTests.task_id, taskId)).all();
    },

    insert(
      row: Omit<FlakyTestRow, 'id' | 'first_seen_at' | 'last_seen_at' | 'seen'> & { at?: string; seen?: string[] },
    ): FlakyTestRow {
      const at = row.at ?? now();
      const { at: _at, ...rest } = row;
      return db
        .insert(flakyTests)
        .values({ seen: [], ...rest, id: newId(), first_seen_at: at, last_seen_at: at })
        .returning()
        .get();
    },

    update(id: string, patch: Partial<Omit<FlakyTestRow, 'id' | 'project_id'>>): FlakyTestRow | undefined {
      return db.update(flakyTests).set(patch).where(eq(flakyTests.id, id)).returning().get();
    },

    now,
  };
}

export type FlakyTestRepository = ReturnType<typeof flakyTestRepository>;
