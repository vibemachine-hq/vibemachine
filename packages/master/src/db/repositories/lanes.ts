import type { Lane, LaneStatus } from '@vibem/shared';
import { and, asc, eq } from 'drizzle-orm';
import { lanes } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export interface LaneInput {
  project_id: string;
  name: string;
  task_ids: string[];
  filter: Lane['filter'];
  owned_paths: string[];
  model?: string | null;
  node?: string | null;
  /** Account, model and effort for the lane's tasks (VM-1910); null = none. */
  run_profile?: Lane['run_profile'];
  ordered?: boolean;
  order_policy?: Lane['order_policy'];
  wait_for_merge?: boolean;
  justification: string;
  created_by: string;
}

export type LaneUpdate = Partial<
  Pick<
    Lane,
    | 'name'
    | 'task_ids'
    | 'ordered'
    | 'order_policy'
    | 'wait_for_merge'
    | 'filter'
    | 'owned_paths'
    | 'model'
    | 'node'
    | 'run_profile'
    | 'decision_id'
    | 'justification'
    | 'paused'
    | 'status'
    | 'closed_at'
    | 'closed_reason'
  >
>;

/** `A` … `Z`, then `AA` … `ZZ` (bijective base 26). */
export function laneKey(n: number): string {
  let out = '';
  let i = n + 1;
  while (i > 0) {
    const r = (i - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    i = Math.floor((i - 1) / 26);
  }
  return out;
}

function keyNumber(key: string): number {
  let n = 0;
  for (const ch of key) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function laneRepository({ db, newId, now }: RepoContext) {
  return {
    /** Keys are never reused within a project: the next one follows the highest ever used. */
    create(input: LaneInput): Lane {
      return db.transaction((tx) => {
        const used = tx
          .select({ key: lanes.key })
          .from(lanes)
          .where(eq(lanes.project_id, input.project_id))
          .all()
          .map((r) => keyNumber(r.key));
        const key = laneKey(used.length === 0 ? 0 : Math.max(...used) + 1);
        return tx
          .insert(lanes)
          .values({
            id: newId(),
            project_id: input.project_id,
            key,
            name: input.name,
            status: 'open',
            task_ids: input.task_ids,
            ordered: input.ordered ?? false,
            order_policy: input.order_policy ?? 'stop',
            wait_for_merge: input.wait_for_merge ?? false,
            filter: input.filter,
            owned_paths: input.owned_paths,
            model: input.model ?? null,
            node: input.node ?? null,
            run_profile: input.run_profile ?? null,
            justification: input.justification,
            decision_id: null,
            paused: null,
            created_by: input.created_by,
            created_at: now(),
            closed_at: null,
            closed_reason: null,
          })
          .returning()
          .get() as Lane;
      });
    },

    get(id: string): Lane | undefined {
      return db.select().from(lanes).where(eq(lanes.id, id)).get() as Lane | undefined;
    },

    getByKey(projectId: string, key: string): Lane | undefined {
      return db
        .select()
        .from(lanes)
        .where(and(eq(lanes.project_id, projectId), eq(lanes.key, key)))
        .get() as Lane | undefined;
    },

    list(projectId: string, filter: { status?: LaneStatus } = {}): Lane[] {
      return db
        .select()
        .from(lanes)
        .where(
          filter.status
            ? and(eq(lanes.project_id, projectId), eq(lanes.status, filter.status))
            : eq(lanes.project_id, projectId),
        )
        .orderBy(asc(lanes.key))
        .all() as Lane[];
    },

    update(id: string, patch: LaneUpdate): Lane | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(lanes)
        .set({ ...values, ...bump() })
        .where(eq(lanes.id, id))
        .returning()
        .get() as Lane | undefined;
    },
  };
}

export type LaneRepository = ReturnType<typeof laneRepository>;
