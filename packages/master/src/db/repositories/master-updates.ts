/** Builds the master started on and their "What's new" lists (task VM-1024). */
import type { MasterUpdate } from '@vibem/shared';
import { desc, eq } from 'drizzle-orm';
import { masterUpdates } from '../schema.js';
import type { RepoContext } from './context.js';

export type MasterUpdateInput = Omit<MasterUpdate, 'id' | 'at' | 'inbox_id'>;

type Row = typeof masterUpdates.$inferSelect;

const toEntry = (r: Row): MasterUpdate => ({
  id: r.id,
  at: r.at,
  from: r.from_build ?? null,
  to: r.to_build,
  source: r.source,
  project: null,
  repo: r.repo,
  merges: r.merges,
  tasks: r.tasks,
  inbox_id: r.inbox_id,
});

export function masterUpdateRepository({ db, newId, now }: RepoContext) {
  const t = masterUpdates;
  return {
    /** Newest first; `project` is filled by the caller (projects may be renamed). */
    list(limit = 50): (MasterUpdate & { project_id: string | null })[] {
      return db
        .select()
        .from(t)
        .orderBy(desc(t.at), desc(t.id))
        .limit(limit)
        .all()
        .map((r) => ({ ...toEntry(r), project_id: r.project_id }));
    },

    /** The build the master last started on (null before the first start). */
    latest(): (MasterUpdate & { project_id: string | null }) | null {
      return this.list(1)[0] ?? null;
    },

    create(input: MasterUpdateInput): MasterUpdate & { project_id: string | null } {
      const row = db
        .insert(t)
        .values({
          id: newId(),
          at: now(),
          from_build: input.from,
          to_build: input.to,
          source: input.source,
          project_id: input.project?.id ?? null,
          repo: input.repo,
          merges: input.merges,
          tasks: input.tasks,
          inbox_id: null,
        })
        .returning()
        .get();
      return { ...toEntry(row), project: input.project, project_id: row.project_id };
    },

    setInbox(id: string, inboxId: string): void {
      db.update(t).set({ inbox_id: inboxId }).where(eq(t.id, id)).run();
    },
  };
}
