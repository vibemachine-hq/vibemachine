/** What the unfinished turn of a controller session got (VM-2354). */
import { and, asc, eq } from 'drizzle-orm';
import type { TurnMessage } from '../../runs/controller-queue.js';
import { controllerTurnInputs } from '../schema.js';
import type { RepoContext } from './context.js';

export function controllerTurnInputsRepository({ db, newId }: RepoContext) {
  return {
    add(runId: string, inputId: string, messages: readonly TurnMessage[]): void {
      if (messages.length === 0) return;
      db.insert(controllerTurnInputs)
        .values(
          messages.map((m) => ({
            id: newId(),
            run_id: runId,
            input_id: inputId,
            text: m.text,
            actor: m.actor,
            inbox_item_id: m.item_id,
            via: m.via ?? null,
            created_at: m.created_at,
          })),
        )
        .run();
    },

    /** Oldest first. */
    list(runId: string): TurnMessage[] {
      return db
        .select()
        .from(controllerTurnInputs)
        .where(eq(controllerTurnInputs.run_id, runId))
        .orderBy(asc(controllerTurnInputs.created_at), asc(controllerTurnInputs.id))
        .all()
        .map((r) => ({
          text: r.text,
          actor: r.actor,
          item_id: r.inbox_item_id,
          created_at: r.created_at,
          via: r.via,
        }));
    },

    /** Forgets what a run's turn got; `inputId`: only that input (its sender took it back). */
    clear(runId: string, inputId?: string): void {
      db.delete(controllerTurnInputs)
        .where(
          and(
            eq(controllerTurnInputs.run_id, runId),
            inputId === undefined ? undefined : eq(controllerTurnInputs.input_id, inputId),
          ),
        )
        .run();
    },
  };
}
