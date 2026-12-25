import type { Milestone, MilestoneStatus } from '@vibem/shared';
import { and, asc, eq } from 'drizzle-orm';
import { milestones } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

export interface MilestoneInput {
  project_id: string;
  /** Default: next free `M<n>` of the project. */
  key?: string;
  title: string;
  acceptance?: string[];
  /** Default: the number in the key. */
  order?: number;
  status?: MilestoneStatus;
}

export type MilestoneUpdate = Partial<
  Pick<Milestone, 'title' | 'acceptance' | 'order' | 'status' | 'checked' | 'failed_check'>
>;

export function milestoneRepository({ db, newId, history }: RepoContext) {
  const record = (m: Milestone, op: 'create' | 'update' | 'delete', version = m.version) =>
    history?.({ entity: 'milestone', entity_id: m.id, project_id: m.project_id, version, op, data: m });
  return {
    create(input: MilestoneInput): Milestone {
      return db.transaction((tx) => {
        let key = input.key;
        if (key === undefined) {
          const used = tx
            .select({ key: milestones.key })
            .from(milestones)
            .where(eq(milestones.project_id, input.project_id))
            .all()
            .map((r) => Number(r.key.slice(1)))
            .filter(Number.isInteger);
          key = `M${used.length === 0 ? 0 : Math.max(...used) + 1}`;
        }
        const row = tx
          .insert(milestones)
          .values({
            id: newId(),
            project_id: input.project_id,
            key,
            title: input.title,
            acceptance: input.acceptance ?? [],
            order: input.order ?? (Number(key.slice(1)) || 0),
            status: input.status ?? 'open',
            checked: null,
            failed_check: null,
          })
          .returning()
          .get();
        record(row, 'create');
        return row;
      });
    },

    get(id: string): Milestone | undefined {
      return db.select().from(milestones).where(eq(milestones.id, id)).get();
    },

    getByKey(projectId: string, key: string): Milestone | undefined {
      return db
        .select()
        .from(milestones)
        .where(and(eq(milestones.project_id, projectId), eq(milestones.key, key)))
        .get();
    },

    list(projectId: string): Milestone[] {
      return db
        .select()
        .from(milestones)
        .where(eq(milestones.project_id, projectId))
        .orderBy(asc(milestones.order), asc(milestones.key))
        .all();
    },

    update(id: string, patch: MilestoneUpdate): Milestone | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      const row = db
        .update(milestones)
        .set({ ...values, ...bump() })
        .where(eq(milestones.id, id))
        .returning()
        .get();
      if (row) record(row, 'update');
      return row;
    },

    /** Tasks of the milestone keep existing with `milestone_id = null`. */
    delete(id: string): boolean {
      const milestone = this.get(id);
      if (milestone) record(milestone, 'delete', milestone.version + 1);
      return db.delete(milestones).where(eq(milestones.id, id)).run().changes > 0;
    },
  };
}

export type MilestoneRepository = ReturnType<typeof milestoneRepository>;
