import type { PipelineRun, PipelineRunStatus } from '@vibem/shared';
import { and, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import {
  pipelineFires,
  pipelinePublishes,
  pipelineRunLogs,
  pipelineRunReplaced,
  pipelineRuns,
  type PublishState,
} from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export type PipelineRunInput = Omit<
  PipelineRun,
  'id' | 'version' | 'created_at' | 'started_at' | 'ended_at' | 'job_id' | 'error' | 'commits' | 'builds'
> &
  Partial<Pick<PipelineRun, 'commits' | 'builds' | 'error' | 'ended_at' | 'started_at'>>;

/** What a `publish` step prepared, approved or pushed (VM-3119). */
export type PipelinePublish = typeof pipelinePublishes.$inferSelect;

export type PipelineRunUpdate = Partial<
  Pick<PipelineRun, 'status' | 'steps' | 'commits' | 'job_id' | 'error' | 'started_at' | 'ended_at'>
>;

/** Pipeline runs and their step logs (SPEC §17.45.5, task VM-988). */
export function pipelineRunRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: PipelineRunInput): PipelineRun {
      return db
        .insert(pipelineRuns)
        .values({
          id: newId(),
          commits: {},
          builds: [],
          ...input,
          job_id: null,
          error: input.error ?? null,
          created_at: now(),
        })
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

    /**
     * The first succeeded run of a project's pipelines (null: the global ones; of `pipelineId` when given) after
     * `since`, oldest first (`deployed:` follow-ups, VM-991). `by: 'started'` (task follow-ups, VM-887): it started
     * after `since`; `by: 'ended'` (chat follow-ups, VM-1298): it ended after `since`, so a deploy already running when
     * the follow-up was registered counts.
     */
    succeededSince(
      projectId: string | null,
      since: string,
      pipelineId?: string,
      by: 'started' | 'ended' = 'started',
    ): PipelineRun | undefined {
      const at =
        by === 'ended'
          ? sql`coalesce(${pipelineRuns.ended_at}, ${pipelineRuns.started_at}, ${pipelineRuns.created_at})`
          : sql`coalesce(${pipelineRuns.started_at}, ${pipelineRuns.created_at})`;
      return db
        .select()
        .from(pipelineRuns)
        .where(
          and(
            projectId === null ? isNull(pipelineRuns.project_id) : eq(pipelineRuns.project_id, projectId),
            pipelineId ? eq(pipelineRuns.pipeline_id, pipelineId) : undefined,
            eq(pipelineRuns.status, 'succeeded'),
            sql`${at} > ${since}`,
          ),
        )
        .orderBy(by === 'ended' ? at : pipelineRuns.created_at, pipelineRuns.id)
        .get();
    },

    /** Removes a pipeline's runs with their logs (they outlive a deleted pipeline otherwise, VM-2100). */
    deleteByPipeline(pipelineId: string): number {
      return db.delete(pipelineRuns).where(eq(pipelineRuns.pipeline_id, pipelineId)).run().changes;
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

    /** What the run's deploy steps replaced (VM-2264); the values are sealed (pipelines/replaced.ts). */
    replaced(runId: string): { scope: string; name: string; value: string }[] {
      return db
        .select({ scope: pipelineRunReplaced.scope, name: pipelineRunReplaced.name, value: pipelineRunReplaced.value })
        .from(pipelineRunReplaced)
        .where(eq(pipelineRunReplaced.run_id, runId))
        .all();
    },

    /** Adds to {@link replaced}; the first value of an object stays. */
    keepReplaced(runId: string, rows: readonly { scope: string; name: string; value: string }[]): void {
      if (!rows.length) return;
      db.insert(pipelineRunReplaced)
        .values(rows.map((r) => ({ ...r, run_id: runId })))
        .onConflictDoNothing()
        .run();
    },

    /** What a `publish` step of a run prepared (VM-3119). */
    publish(runId: string, step: string): PipelinePublish | undefined {
      return db
        .select()
        .from(pipelinePublishes)
        .where(and(eq(pipelinePublishes.run_id, runId), eq(pipelinePublishes.step, step)))
        .get();
    },

    /** Keeps what a publish step prepared, in place of what it prepared before. */
    savePublish(row: PipelinePublish): void {
      const { run_id: _run, step: _step, ...set } = row;
      db.insert(pipelinePublishes)
        .values(row)
        .onConflictDoUpdate({ target: [pipelinePublishes.run_id, pipelinePublishes.step], set })
        .run();
    },

    setPublishState(runId: string, step: string, state: PublishState): void {
      db.update(pipelinePublishes)
        .set({ state })
        .where(and(eq(pipelinePublishes.run_id, runId), eq(pipelinePublishes.step, step)))
        .run();
    },

    /** The commits VibeMachine pushed (or was about to) to a branch of a repo, the newest first. */
    publishedCommits(repoId: string, remote: string, branch: string): string[] {
      return db
        .select({ sha: pipelinePublishes.commit_sha })
        .from(pipelinePublishes)
        .where(
          and(
            eq(pipelinePublishes.repo_id, repoId),
            eq(pipelinePublishes.remote, remote),
            eq(pipelinePublishes.branch, branch),
            inArray(pipelinePublishes.state, ['approved', 'pushed']),
          ),
        )
        .orderBy(desc(pipelinePublishes.at))
        .all()
        .flatMap((r) => (r.sha ? [r.sha] : []));
    },

    /**
     * Records a trigger fire once (task VM-989): false when the pipeline already fired for `key` (the dedupe key).
     */
    fire(pipelineId: string, key: string, outcome: string, at: string): boolean {
      return (
        db.insert(pipelineFires).values({ pipeline_id: pipelineId, key, outcome, at }).onConflictDoNothing().run()
          .changes > 0
      );
    },

    /** Links a fire to the run it created. */
    fireRun(pipelineId: string, key: string, runId: string, outcome = 'run'): void {
      db.update(pipelineFires)
        .set({ run_id: runId, outcome })
        .where(and(eq(pipelineFires.pipeline_id, pipelineId), eq(pipelineFires.key, key)))
        .run();
    },

    /** Fires of a pipeline since `at` with one of `outcomes` (the loop guard counts them). */
    firesSince(pipelineId: string, at: string, outcomes: readonly string[]): number {
      return (
        db
          .select({ n: count() })
          .from(pipelineFires)
          .where(
            and(
              eq(pipelineFires.pipeline_id, pipelineId),
              gte(pipelineFires.at, at),
              inArray(pipelineFires.outcome, [...outcomes]),
            ),
          )
          .get()?.n ?? 0
      );
    },

    /** The newest fire whose key starts with `prefix` (schedule triggers: the last slot fired). */
    lastFire(pipelineId: string, prefix: string): { key: string; at: string } | undefined {
      return db
        .select({ key: pipelineFires.key, at: pipelineFires.at })
        .from(pipelineFires)
        .where(and(eq(pipelineFires.pipeline_id, pipelineId), sql`${pipelineFires.key} like ${`${prefix}%`}`))
        .orderBy(desc(pipelineFires.at))
        .limit(1)
        .get();
    },
  };
}
