import type { GitLink, GitLinkIntake, GitLinkKind, GitLinkState } from '@vibem/shared';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { gitLinks } from '../schema.js';
import { bump, defined, type RepoContext } from './context.js';

export interface GitLinkInput {
  project_id: string;
  repo_id: string;
  kind: GitLinkKind;
  number: number;
  url: string;
  title: string;
  state?: GitLinkState;
  run_id?: string | null;
  task_ids?: string[];
  head?: string | null;
  base?: string | null;
  seen?: GitLink['seen'];
  author?: string | null;
  author_id?: string | null;
  intake?: GitLinkIntake | null;
  intake_reason?: string | null;
  /** Issues: the task status already reported (a tracker's agreed status from the start, VM-846). */
  reported?: string | null;
  /** Tracker issues: the issue's own mapped status now (VM-2426). */
  remote_status?: string | null;
}

export type GitLinkUpdate = Partial<
  Pick<
    GitLink,
    | 'url'
    | 'title'
    | 'state'
    | 'task_ids'
    | 'run_id'
    | 'seen'
    | 'intake'
    | 'intake_reason'
    | 'reported'
    | 'remote_status'
  >
>;

/** Pull requests and synced issues (SPEC §17.13, task VM-21). */
export function gitLinkRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: GitLinkInput): GitLink {
      const at = now();
      return db
        .insert(gitLinks)
        .values({
          id: newId(),
          project_id: input.project_id,
          repo_id: input.repo_id,
          kind: input.kind,
          number: input.number,
          url: input.url,
          title: input.title,
          state: input.state ?? 'open',
          run_id: input.run_id ?? null,
          task_ids: input.task_ids ?? [],
          head: input.head ?? null,
          base: input.base ?? null,
          seen: input.seen ?? { comment: 0, review: 0 },
          author: input.author ?? null,
          author_id: input.author_id ?? null,
          intake: input.intake ?? null,
          intake_reason: input.intake_reason ?? null,
          reported: input.reported ?? null,
          remote_status: input.remote_status ?? null,
          created_at: at,
          updated_at: at,
        })
        .returning()
        .get();
    },

    get(id: string): GitLink | undefined {
      return db.select().from(gitLinks).where(eq(gitLinks.id, id)).get();
    },

    find(repoId: string, kind: GitLinkKind, number: number): GitLink | undefined {
      return db
        .select()
        .from(gitLinks)
        .where(and(eq(gitLinks.repo_id, repoId), eq(gitLinks.kind, kind), eq(gitLinks.number, number)))
        .get();
    },

    /** Newest first. */
    list(
      filter: { project_id?: string; repo_id?: string; kind?: GitLinkKind; state?: GitLinkState[] } = {},
    ): GitLink[] {
      const where = [
        filter.project_id ? eq(gitLinks.project_id, filter.project_id) : undefined,
        filter.repo_id ? eq(gitLinks.repo_id, filter.repo_id) : undefined,
        filter.kind ? eq(gitLinks.kind, filter.kind) : undefined,
        filter.state?.length ? inArray(gitLinks.state, filter.state) : undefined,
      ].filter((w) => w !== undefined);
      return db
        .select()
        .from(gitLinks)
        .where(where.length ? and(...where) : undefined)
        .orderBy(desc(gitLinks.created_at), asc(gitLinks.id))
        .all();
    },

    /** Links of a task (it is in `task_ids`). */
    forTask(projectId: string, taskId: string): GitLink[] {
      return this.list({ project_id: projectId }).filter((l) => l.task_ids.includes(taskId));
    },

    /** Deletes every link of a project (its git provider changed, VM-1355); returns how many. */
    removeForProject(projectId: string): number {
      return db.delete(gitLinks).where(eq(gitLinks.project_id, projectId)).run().changes;
    },

    /** Deletes links (their repo is another repository now, VM-2312); returns how many. */
    remove(ids: readonly string[]): number {
      let n = 0;
      for (const id of ids) n += db.delete(gitLinks).where(eq(gitLinks.id, id)).run().changes;
      return n;
    },

    update(id: string, patch: GitLinkUpdate): GitLink | undefined {
      return db
        .update(gitLinks)
        .set({ ...defined(patch), ...bump(), updated_at: now() })
        .where(eq(gitLinks.id, id))
        .returning()
        .get();
    },
  };
}
