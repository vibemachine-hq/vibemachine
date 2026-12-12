/** Work cycles of a project (task VM-1607): one row per cycle, numbered per project. */
import type { Cycle, CycleStateName } from '@vibem/shared';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { cycles } from '../schema.js';
import type { RepoContext } from './context.js';

export function cycleRepository({ db, newId, now }: RepoContext) {
  return {
    /** Opens the project's next cycle (`filling`). */
    open(projectId: string, size: number): Cycle {
      const last = db
        .select({ seq: cycles.seq })
        .from(cycles)
        .where(eq(cycles.project_id, projectId))
        .orderBy(desc(cycles.seq))
        .limit(1)
        .get();
      return db
        .insert(cycles)
        .values({
          id: newId(),
          project_id: projectId,
          seq: (last?.seq ?? 0) + 1,
          state: 'filling',
          size,
          opened_at: now(),
          full_at: null,
          test_started_at: null,
          done_at: null,
          closed_by: null,
        })
        .returning()
        .get() as Cycle;
    },

    get(projectId: string, seq: number): Cycle | undefined {
      return db
        .select()
        .from(cycles)
        .where(and(eq(cycles.project_id, projectId), eq(cycles.seq, seq)))
        .get() as Cycle | undefined;
    },

    /** The project's cycles in `states`, oldest first. */
    list(projectId: string, states?: readonly CycleStateName[]): Cycle[] {
      const where = states
        ? and(eq(cycles.project_id, projectId), inArray(cycles.state, [...states]))
        : eq(cycles.project_id, projectId);
      return db.select().from(cycles).where(where).orderBy(asc(cycles.seq)).all() as Cycle[];
    },

    update(id: string, patch: Partial<Omit<Cycle, 'id' | 'project_id' | 'seq'>>): Cycle | undefined {
      return db.update(cycles).set(patch).where(eq(cycles.id, id)).returning().get() as Cycle | undefined;
    },

    /** The time the repository writes (for transitions recorded in the same step). */
    now,
  };
}

export type CycleRepository = ReturnType<typeof cycleRepository>;
