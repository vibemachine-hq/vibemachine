import type { RunLogEntry } from '@vibem/shared';
import { asc, eq } from 'drizzle-orm';
import { runLog } from '../schema.js';
import type { RepoContext } from './context.js';

export type RunLogInput = Omit<RunLogEntry, 'seq'> & { run_id: string };

/** The run's system log (task VM-54); entries go with the run (FK cascade). */
export function runLogRepository({ db }: RepoContext) {
  return {
    append(input: RunLogInput): RunLogEntry {
      const { run_id: _run, ...entry } = db.insert(runLog).values(input).returning().get();
      return entry as RunLogEntry;
    },

    /** Entries of a run in order. */
    list(runId: string): RunLogEntry[] {
      return db
        .select({
          seq: runLog.seq,
          step: runLog.step,
          state: runLog.state,
          at: runLog.at,
          duration_ms: runLog.duration_ms,
          source: runLog.source,
          detail: runLog.detail,
          output: runLog.output,
          hint: runLog.hint,
        })
        .from(runLog)
        .where(eq(runLog.run_id, runId))
        .orderBy(asc(runLog.seq))
        .all() as RunLogEntry[];
    },
  };
}

export type RunLogRepository = ReturnType<typeof runLogRepository>;
