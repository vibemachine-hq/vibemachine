import type { Runbook, RunbookInput, RunbookTrigger } from '@vibem/shared';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { runbooks } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export interface RunbookCreateInput {
  project_id: string;
  name: string;
  prompt: string;
  inputs?: RunbookInput[];
  requires?: Runbook['requires'];
  expected_result?: string;
  policy?: 'ask' | 'auto';
  trigger?: RunbookTrigger | null;
  created_by: string;
}

export type RunbookUpdate = Partial<
  Pick<
    Runbook,
    'name' | 'prompt' | 'inputs' | 'requires' | 'expected_result' | 'policy' | 'trigger' | 'last_run_id' | 'last_run_at'
  >
>;

/** Runbooks of projects (SPEC §17.34, task 456). */
export function runbookRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: RunbookCreateInput): Runbook {
      const at = now();
      return db
        .insert(runbooks)
        .values({
          id: newId(),
          project_id: input.project_id,
          name: input.name,
          prompt: input.prompt,
          inputs: input.inputs ?? [],
          requires: input.requires ?? { tools: [], devices: [] },
          expected_result: input.expected_result ?? '',
          policy: input.policy ?? 'ask',
          trigger: input.trigger ?? null,
          created_by: input.created_by,
          created_at: at,
          updated_at: at,
          last_run_id: null,
          last_run_at: null,
        })
        .returning()
        .get();
    },

    get(id: string): Runbook | undefined {
      return db.select().from(runbooks).where(eq(runbooks.id, id)).get();
    },

    getByName(projectId: string, name: string): Runbook | undefined {
      return db
        .select()
        .from(runbooks)
        .where(and(eq(runbooks.project_id, projectId), eq(runbooks.name, name)))
        .get();
    },

    list(projectId: string): Runbook[] {
      return db.select().from(runbooks).where(eq(runbooks.project_id, projectId)).orderBy(asc(runbooks.name)).all();
    },

    /** Runbooks of every project with a trigger (task VM-31: matched against a device that came online). */
    withTrigger(): Runbook[] {
      return db.select().from(runbooks).where(isNotNull(runbooks.trigger)).orderBy(asc(runbooks.name)).all();
    },

    /** The runbook whose newest run is `runId` (for the run's end). */
    byRun(runId: string): Runbook | undefined {
      return db.select().from(runbooks).where(eq(runbooks.last_run_id, runId)).get();
    },

    update(id: string, patch: RunbookUpdate): Runbook | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(runbooks)
        .set({ ...values, updated_at: now(), ...bump() })
        .where(eq(runbooks.id, id))
        .returning()
        .get();
    },

    /** Stores the newest run (VM-2578): no edit, so `version` and `updated_at` stay and an open edit is not stale. */
    record(id: string, patch: Pick<RunbookUpdate, 'last_run_id' | 'last_run_at'>): Runbook | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db.update(runbooks).set(values).where(eq(runbooks.id, id)).returning().get();
    },

    delete(id: string): boolean {
      return db.delete(runbooks).where(eq(runbooks.id, id)).run().changes > 0;
    },
  };
}
