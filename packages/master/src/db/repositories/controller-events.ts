/** Requests from runs to a controller (task VM-3159). */
import type { ControllerEvent, ControllerEventKind, ControllerEventState } from '@vibem/shared';
import { and, asc, desc, eq, gte, inArray, isNotNull, lt } from 'drizzle-orm';
import { controllerEvents } from '../schema.js';
import type { RepoContext } from './context.js';

/** A stored event with what only its delivery needs. */
export type ControllerEventRow = typeof controllerEvents.$inferSelect;

export interface ControllerEventInput {
  project_id: string;
  kind: ControllerEventKind;
  source: string;
  source_run_id?: string | null;
  title: string;
  text: string;
  urgent?: boolean;
  inbox_item_id?: string | null;
  diagnosis_id?: string | null;
}

export type ControllerEventPatch = Partial<Omit<ControllerEventRow, 'id' | 'project_id' | 'created_at'>>;

/** The event as the API shows it. */
export function controllerEventView(row: ControllerEventRow): ControllerEvent {
  const { queued: _q, turn_run: _t, back_to: _b, failures: _f, ...event } = row;
  return { ...event, thread: event.thread.map(({ in_turn: _i, ...m }) => m) };
}

export function controllerEventsRepository({ db, newId, now }: RepoContext) {
  const oldest = [asc(controllerEvents.created_at), asc(controllerEvents.id)] as const;
  return {
    create(input: ControllerEventInput): ControllerEventRow {
      return db
        .insert(controllerEvents)
        .values({
          id: newId(),
          project_id: input.project_id,
          kind: input.kind,
          source: input.source,
          source_run_id: input.source_run_id ?? null,
          title: input.title,
          text: input.text,
          urgent: input.urgent ?? false,
          state: 'new',
          inbox_item_id: input.inbox_item_id ?? null,
          diagnosis_id: input.diagnosis_id ?? null,
          thread: [],
          run_ids: [],
          created_at: now(),
          queued: true,
        })
        .returning()
        .get();
    },

    get(id: string): ControllerEventRow | undefined {
      return db.select().from(controllerEvents).where(eq(controllerEvents.id, id)).get();
    },

    update(id: string, patch: ControllerEventPatch): ControllerEventRow | undefined {
      return db.update(controllerEvents).set(patch).where(eq(controllerEvents.id, id)).returning().get();
    },

    /** What has to go to a controller, oldest first; optionally one project's. */
    listQueued(projectId?: string): ControllerEventRow[] {
      return db
        .select()
        .from(controllerEvents)
        .where(
          and(eq(controllerEvents.queued, true), projectId ? eq(controllerEvents.project_id, projectId) : undefined),
        )
        .orderBy(...oldest)
        .all();
    },

    /** Those a session works on right now. */
    listInTurn(): ControllerEventRow[] {
      return db.select().from(controllerEvents).where(isNotNull(controllerEvents.turn_run)).all();
    },

    /** The newest `limit` events of a project's controller, oldest first. */
    listByProject(projectId: string, limit = 1000): ControllerEventRow[] {
      return db
        .select()
        .from(controllerEvents)
        .where(eq(controllerEvents.project_id, projectId))
        .orderBy(desc(controllerEvents.created_at), desc(controllerEvents.id))
        .limit(limit)
        .all()
        .reverse();
    },

    /** The newest event about an inbox item. */
    byItem(itemId: string): ControllerEventRow | undefined {
      return db
        .select()
        .from(controllerEvents)
        .where(eq(controllerEvents.inbox_item_id, itemId))
        .orderBy(desc(controllerEvents.created_at), desc(controllerEvents.id))
        .get();
    },

    byDiagnosis(id: string): ControllerEventRow | undefined {
      return db
        .select()
        .from(controllerEvents)
        .where(eq(controllerEvents.diagnosis_id, id))
        .orderBy(desc(controllerEvents.created_at), desc(controllerEvents.id))
        .get();
    },

    /** Events that came to rest in `[since, until)`, oldest first (the daily digest). */
    listSettled(since: string, until: string, states: readonly ControllerEventState[]): ControllerEventRow[] {
      return db
        .select()
        .from(controllerEvents)
        .where(
          and(
            gte(controllerEvents.settled_at, since),
            lt(controllerEvents.settled_at, until),
            inArray(controllerEvents.state, [...states]),
          ),
        )
        .orderBy(...oldest)
        .all();
    },
  };
}
