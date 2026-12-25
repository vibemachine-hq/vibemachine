import type { Automation, AutomationAction, AutomationExecution, AutomationWhen } from '@vibem/shared';
import { and, asc, count, desc, eq, gte, isNull, or } from 'drizzle-orm';
import { automationExecutions, automations } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export interface AutomationInput {
  project_id: string | null;
  name: string;
  enabled?: boolean;
  when: AutomationWhen;
  then: AutomationAction;
  max_per_hour?: number;
}

export type AutomationUpdate = Partial<Omit<AutomationInput, 'project_id'>>;

type ExecutionStatus = AutomationExecution['status'];

/** Automation rules and their execution log (SPEC §17.11, task 159). */
export function automationRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: AutomationInput): Automation {
      const at = now();
      return db
        .insert(automations)
        .values({
          id: newId(),
          project_id: input.project_id,
          name: input.name,
          enabled: input.enabled ?? true,
          when: input.when,
          then: input.then,
          max_per_hour: input.max_per_hour ?? 20,
          created_at: at,
          updated_at: at,
        })
        .returning()
        .get();
    },

    get(id: string): Automation | undefined {
      return db.select().from(automations).where(eq(automations.id, id)).get();
    },

    /** Every rule (`project_id` given: that project's and the global ones), oldest first. */
    list(filter: { project_id?: string; enabled?: boolean } = {}): Automation[] {
      return db
        .select()
        .from(automations)
        .where(
          and(
            filter.project_id !== undefined
              ? or(eq(automations.project_id, filter.project_id), isNull(automations.project_id))
              : undefined,
            filter.enabled !== undefined ? eq(automations.enabled, filter.enabled) : undefined,
          ),
        )
        .orderBy(asc(automations.created_at), asc(automations.id))
        .all();
    },

    update(id: string, patch: AutomationUpdate): Automation | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(automations)
        .set({ ...values, updated_at: now(), ...bump() })
        .where(eq(automations.id, id))
        .returning()
        .get();
    },

    delete(id: string): boolean {
      return db.delete(automations).where(eq(automations.id, id)).run().changes > 0;
    },

    /**
     * Claims the execution of a rule for one event: inserts a `running` row, or returns undefined when the event was
     * already handled (at-least-once delivery after a crash or retry).
     */
    claim(input: {
      automation_id: string;
      event_seq: number;
      event_type: string;
      project_id: string | null;
      status?: ExecutionStatus;
      result?: Record<string, unknown> | null;
      /** The service's clock (the hourly limit compares these times). */
      at?: string;
    }): AutomationExecution | undefined {
      const at = input.at ?? now();
      const done = input.status !== undefined && input.status !== 'running';
      return db
        .insert(automationExecutions)
        .values({
          id: newId(),
          automation_id: input.automation_id,
          event_seq: input.event_seq,
          event_type: input.event_type,
          project_id: input.project_id,
          status: input.status ?? 'running',
          result: input.result ?? null,
          error: null,
          started_at: at,
          ended_at: done ? at : null,
        })
        .onConflictDoNothing()
        .returning()
        .get();
    },

    finish(
      id: string,
      status: Exclude<ExecutionStatus, 'running'>,
      out: { result?: Record<string, unknown> | null; error?: string | null; at?: string } = {},
    ): AutomationExecution | undefined {
      return db
        .update(automationExecutions)
        .set({ status, result: out.result ?? null, error: out.error ?? null, ended_at: out.at ?? now() })
        .where(eq(automationExecutions.id, id))
        .returning()
        .get();
    },

    /** One execution by id. */
    execution(id: string): AutomationExecution | undefined {
      return db.select().from(automationExecutions).where(eq(automationExecutions.id, id)).get();
    },

    /** Sets the result of a still running execution (an async action's job id, task 356). */
    setResult(id: string, result: Record<string, unknown>): void {
      db.update(automationExecutions).set({ result }).where(eq(automationExecutions.id, id)).run();
    },

    /** Every execution still `running`, oldest first. */
    running(): AutomationExecution[] {
      return db
        .select()
        .from(automationExecutions)
        .where(eq(automationExecutions.status, 'running'))
        .orderBy(asc(automationExecutions.started_at), asc(automationExecutions.id))
        .all();
    },

    /** A rule's executions, newest first: all of them (the API filters and pages them), or the newest `limit`. */
    executions(automationId: string, limit?: number): AutomationExecution[] {
      const rows = db
        .select()
        .from(automationExecutions)
        .where(eq(automationExecutions.automation_id, automationId))
        .orderBy(desc(automationExecutions.started_at), desc(automationExecutions.id));
      return limit === undefined ? rows.all() : rows.limit(limit).all();
    },

    /** Whether the rule's hourly limit skipped an event since `since`. */
    skippedSince(automationId: string, since: string): boolean {
      return (
        db
          .select({ id: automationExecutions.id })
          .from(automationExecutions)
          .where(
            and(
              eq(automationExecutions.automation_id, automationId),
              gte(automationExecutions.started_at, since),
              eq(automationExecutions.status, 'skipped'),
            ),
          )
          .limit(1)
          .get() !== undefined
      );
    },

    /** Executions (not skipped) of a rule since `since` — the hourly loop guard. */
    countSince(automationId: string, since: string): number {
      return (
        db
          .select({ n: count() })
          .from(automationExecutions)
          .where(
            and(
              eq(automationExecutions.automation_id, automationId),
              gte(automationExecutions.started_at, since),
              or(
                eq(automationExecutions.status, 'running'),
                eq(automationExecutions.status, 'succeeded'),
                eq(automationExecutions.status, 'failed'),
              ),
            ),
          )
          .get()?.n ?? 0
      );
    },
  };
}
