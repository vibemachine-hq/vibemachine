import type { PipelineRun, PipelineRunStatus } from '@vibem/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { pipelineRunLogs, pipelineRuns } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export type PipelineRunInput = Omit<
  PipelineRun,
  'id' | 'version' | 'created_at' | 'started_at' | 'ended_at' | 'job_id' | 'error'
> &
  Partial<Pick<PipelineRun, 'error' | 'ended_at' | 'started_at'>>;

export type PipelineRunUpdate = Partial<
  Pick<PipelineRun, 'status' | 'steps' | 'job_id' | 'error' | 'started_at' | 'ended_at'>
>;

/** Pipeline runs and their step logs (SPEC §17.45.5, task VM-988). */
export function pipelineRunRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: PipelineRunInput): PipelineRun {
      return db
        .insert(pipelineRuns)
        .values({ id: newId(), ...input, job_id: null, error: input.error ?? null, created_at: now() })
        .returning()
        .get();
    },

    get(id: string): PipelineRun | undefined {
      return db.select().from(pipelineRuns).where(eq(pipelineRuns.id, id)).get();
    },

    /** A pipeline's runs, newest first; `statuses` narrows them. */
    list(pipelineId: string, statuses?: readonly PipelineRunStatus[]): PipelineRun[] {
      return db
        .select()
        .from(pipelineRuns)
        .where(
          and(
            eq(pipelineRuns.pipeline_id, pipelineId),
            statuses ? inArray(pipelineRuns.status, [...statuses]) : undefined,
          ),
        )
        .orderBy(desc(pipelineRuns.created_at), desc(pipelineRuns.id))
        .all();
    },

    /** Runs in any of `statuses` (every pipeline). */
    byStatus(statuses: readonly PipelineRunStatus[]): PipelineRun[] {
      return db
        .select()
        .from(pipelineRuns)
        .where(inArray(pipelineRuns.status, [...statuses]))
        .all();
    },

    /** Updates a run; with `from`, only while it is in one of those statuses (undefined otherwise). */
    update(id: string, patch: PipelineRunUpdate, from?: readonly PipelineRunStatus[]): PipelineRun | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(pipelineRuns)
        .set({ ...values, ...bump() })
        .where(and(eq(pipelineRuns.id, id), from ? inArray(pipelineRuns.status, [...from]) : undefined))
        .returning()
        .get();
    },

    /** Replaces a step's log (the caller keeps the tail). */
    setLog(runId: string, step: string, text: string): void {
      db.insert(pipelineRunLogs)
        .values({ run_id: runId, step, text })
        .onConflictDoUpdate({ target: [pipelineRunLogs.run_id, pipelineRunLogs.step], set: { text } })
        .run();
    },

    /** Every step's log of a run: `{step: text}`. */
    logs(runId: string): Record<string, string> {
      const rows = db.select().from(pipelineRunLogs).where(eq(pipelineRunLogs.run_id, runId)).all();
      return Object.fromEntries(rows.map((r) => [r.step, r.text]));
    },
  };
}
