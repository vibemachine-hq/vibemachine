import type { Pipeline, PipelineBuildInput, PipelineRules, PipelineStep, PipelineTrigger } from '@vibem/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { chatRequests, followups, pipelines } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export interface PipelineInput {
  project_id: string | null;
  name: string;
  description?: string;
  enabled?: boolean;
  triggers: PipelineTrigger[];
  rules: PipelineRules;
  vars: Record<string, string>;
  secrets: { env: string; secret: string }[];
  builds?: PipelineBuildInput[];
  steps: PipelineStep[];
  rollback_steps: PipelineStep[];
  approval?: boolean;
  runs_may_run?: boolean;
  created_by: string;
}

export type PipelineUpdate = Partial<Omit<PipelineInput, 'project_id' | 'created_by'>>;

/**
 * Pipelines (SPEC §17.45, task VM-987). Every version is kept in the entity history (§17.18): a run records the
 * version it ran with, and `/history` reverts a definition.
 */
export function pipelineRepository({ db, newId, now, history }: RepoContext) {
  const record = (p: Pipeline, op: 'create' | 'update' | 'delete') =>
    history?.({ entity: 'pipeline', entity_id: p.id, project_id: p.project_id, version: p.version, op, data: p });
  /** Waiting follow-ups, a chat's too, name the pipeline they wait for by its current name (VM-2950). */
  const renameInFollowups = (tx: Pick<typeof db, 'update'>, id: string, name: string) => {
    tx.update(followups)
      .set({ env: name, when: sql`substr(${followups.when}, 1, instr(${followups.when}, '@')) || ${name}` })
      .where(and(eq(followups.pipeline_id, id), eq(followups.status, 'waiting')))
      .run();
    tx.update(chatRequests)
      .set({ spec: sql`json_set(${chatRequests.spec}, '$.when.pipeline', ${name})` })
      .where(
        and(
          eq(chatRequests.kind, 'follow_up'),
          eq(chatRequests.state, 'pending'),
          sql`json_extract(${chatRequests.spec}, '$.when.pipeline_id') = ${id}`,
        ),
      )
      .run();
  };
  return {
    create(input: PipelineInput): Pipeline {
      const at = now();
      const row = db
        .insert(pipelines)
        .values({
          id: newId(),
          ...input,
          description: input.description ?? '',
          enabled: input.enabled ?? true,
          approval: input.approval ?? false,
          runs_may_run: input.runs_may_run ?? false,
          created_at: at,
          updated_at: at,
        })
        .returning()
        .get();
      record(row, 'create');
      return row;
    },

    get(id: string): Pipeline | undefined {
      return db.select().from(pipelines).where(eq(pipelines.id, id)).get();
    },

    /** By name in a project, or among the global pipelines (`projectId` null). */
    getByName(projectId: string | null, name: string): Pipeline | undefined {
      return db
        .select()
        .from(pipelines)
        .where(
          and(
            projectId === null ? isNull(pipelines.project_id) : eq(pipelines.project_id, projectId),
            eq(pipelines.name, name),
          ),
        )
        .get();
    },

    /** A project's pipelines; `null` = the global ones; `undefined` = all. */
    list(projectId?: string | null): Pipeline[] {
      const q = db.select().from(pipelines);
      const rows =
        projectId === undefined
          ? q.all()
          : q.where(projectId === null ? isNull(pipelines.project_id) : eq(pipelines.project_id, projectId)).all();
      return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },

    update(id: string, patch: PipelineUpdate): Pipeline | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      const row = db.transaction((tx) => {
        const before = tx.select({ name: pipelines.name }).from(pipelines).where(eq(pipelines.id, id)).get();
        const after = tx
          .update(pipelines)
          .set({ ...values, updated_at: now(), ...bump() })
          .where(eq(pipelines.id, id))
          .returning()
          .get();
        if (before && after && before.name !== after.name) renameInFollowups(tx, id, after.name);
        return after;
      });
      if (row) record(row, 'update');
      return row;
    },

    delete(id: string): boolean {
      const row = this.get(id);
      const gone = db.delete(pipelines).where(eq(pipelines.id, id)).run().changes > 0;
      if (row && gone) record(row, 'delete');
      return gone;
    },
  };
}
