/** Pause points (task VM-95). */
import type { PausePoint, PausePointTrigger } from '@vibem/shared';
import { asc, eq } from 'drizzle-orm';
import { pausePoints } from '../schema.js';
import type { RepoContext } from './context.js';

export interface PausePointInput {
  project_id: string;
  trigger: PausePointTrigger;
  label: string;
  focus?: boolean;
  allow?: string[];
  recurring?: boolean;
  created_by: string;
}

export function pausePointRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: PausePointInput): PausePoint {
      return db
        .insert(pausePoints)
        .values({
          id: newId(),
          project_id: input.project_id,
          trigger: input.trigger,
          label: input.label,
          focus: input.focus ?? false,
          allow: input.allow ?? [],
          recurring: input.recurring ?? false,
          created_by: input.created_by,
          created_at: now(),
          fired_at: null,
        })
        .returning()
        .get();
    },

    get(id: string): PausePoint | undefined {
      return db.select().from(pausePoints).where(eq(pausePoints.id, id)).get();
    },

    /** Oldest first. */
    list(projectId: string): PausePoint[] {
      return db
        .select()
        .from(pausePoints)
        .where(eq(pausePoints.project_id, projectId))
        .orderBy(asc(pausePoints.created_at), asc(pausePoints.id))
        .all();
    },

    markFired(id: string, at: string): PausePoint | undefined {
      return db.update(pausePoints).set({ fired_at: at }).where(eq(pausePoints.id, id)).returning().get();
    },

    delete(id: string): boolean {
      return db.delete(pausePoints).where(eq(pausePoints.id, id)).run().changes > 0;
    },
  };
}

export type PausePointRepository = ReturnType<typeof pausePointRepository>;
