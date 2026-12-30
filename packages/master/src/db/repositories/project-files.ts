import { and, asc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { projectFileCopies, projectFiles, projectFileUploads } from '../schema.js';
import type { RepoContext } from './context.js';

export type ProjectFileRow = typeof projectFiles.$inferSelect;
export type ProjectFileUploadRow = typeof projectFileUploads.$inferSelect;
export type ProjectFileCopyRow = typeof projectFileCopies.$inferSelect;

/** One child of a folder: an entry of its own, or a folder made by what lies below it. */
export interface ProjectFileChild {
  name: string;
  size: number;
  files: number;
  /** Entries below it. */
  below: number;
}

/** Everything strictly below folder `dir` (`''` = all): `/` sorts right before `0`, so the key range is exact. */
function below(projectId: string, dir: string) {
  const own = eq(projectFiles.project_id, projectId);
  return dir === ''
    ? own
    : and(own, sql`${projectFiles.path} > ${dir + '/'}`, sql`${projectFiles.path} < ${dir + '0'}`);
}

/** Project files (SPEC §17.46, task VM-3075): entries, open uploads and the nodes' copies. */
export function projectFileRepository({ db, now }: RepoContext) {
  return {
    get(projectId: string, path: string): ProjectFileRow | undefined {
      return db
        .select()
        .from(projectFiles)
        .where(and(eq(projectFiles.project_id, projectId), eq(projectFiles.path, path)))
        .get();
    },

    list(projectId: string): ProjectFileRow[] {
      return db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.project_id, projectId))
        .orderBy(asc(projectFiles.path))
        .all();
    },

    put(row: Omit<ProjectFileRow, 'added_at'>): void {
      const values = { ...row, added_at: now() };
      db.insert(projectFiles)
        .values(values)
        .onConflictDoUpdate({ target: [projectFiles.project_id, projectFiles.path], set: values })
        .run();
    },

    hasBelow(projectId: string, dir: string): boolean {
      return (
        db.select({ path: projectFiles.path }).from(projectFiles).where(below(projectId, dir)).limit(1).get() !==
        undefined
      );
    },

    /** Removes `path` and everything below it; returns what went. */
    remove(projectId: string, path: string): ProjectFileRow[] {
      const where = or(
        and(eq(projectFiles.project_id, projectId), eq(projectFiles.path, path)),
        below(projectId, path),
      );
      return db.delete(projectFiles).where(where).returning().all();
    },

    /** The direct children of `dir` by name, at most `limit`. */
    children(projectId: string, dir: string, limit: number): ProjectFileChild[] {
      const rest = sql`substr(${projectFiles.path}, ${dir === '' ? sql`1` : sql`length(${dir}) + 2`})`;
      const name = sql<string>`CASE WHEN instr(${rest}, '/') = 0 THEN ${rest} ELSE substr(${rest}, 1, instr(${rest}, '/') - 1) END`;
      return db
        .select({
          name: name.as('name'),
          size: sql<number>`sum(${projectFiles.size})`,
          files: sql<number>`sum(${projectFiles.type} = 'file')`,
          below: sql<number>`sum(instr(${rest}, '/') > 0)`,
        })
        .from(projectFiles)
        .where(below(projectId, dir))
        .groupBy(sql`1`)
        .orderBy(sql`1`)
        .limit(limit)
        .all();
    },

    totals(projectId: string): { entries: number; files: number; bytes: number } {
      return db
        .select({
          entries: sql<number>`count(*)`,
          files: sql<number>`coalesce(sum(${projectFiles.type} = 'file'), 0)`,
          bytes: sql<number>`coalesce(sum(${projectFiles.size}), 0)`,
        })
        .from(projectFiles)
        .where(eq(projectFiles.project_id, projectId))
        .get()!;
    },

    /** Size of each different content of the project. */
    contents(projectId: string): Map<string, number> {
      const rows = db
        .selectDistinct({ sha256: projectFiles.sha256, size: projectFiles.size })
        .from(projectFiles)
        .where(and(eq(projectFiles.project_id, projectId), eq(projectFiles.type, 'file')))
        .all();
      return new Map(rows.map((r) => [r.sha256!, r.size]));
    },

    /** Entries holding this content. */
    uses(projectId: string, sha256: string): number {
      return db
        .select({ n: sql<number>`count(*)` })
        .from(projectFiles)
        .where(and(eq(projectFiles.project_id, projectId), eq(projectFiles.sha256, sha256)))
        .get()!.n;
    },

    // ── Uploads ──
    upload(projectId: string, id: string): ProjectFileUploadRow | undefined {
      return db
        .select()
        .from(projectFileUploads)
        .where(and(eq(projectFileUploads.id, id), eq(projectFileUploads.project_id, projectId)))
        .get();
    },

    /** Open uploads of one project, or of all. */
    uploads(projectId?: string): ProjectFileUploadRow[] {
      const q = db.select().from(projectFileUploads);
      return (projectId ? q.where(eq(projectFileUploads.project_id, projectId)) : q)
        .orderBy(asc(projectFileUploads.path))
        .all();
    },

    staleUploads(before: string): ProjectFileUploadRow[] {
      return db.select().from(projectFileUploads).where(lt(projectFileUploads.updated_at, before)).all();
    },

    addUpload(row: Omit<ProjectFileUploadRow, 'updated_at' | 'received'>): void {
      db.insert(projectFileUploads)
        .values({ ...row, received: 0, updated_at: now() })
        .run();
    },

    touchUpload(id: string, patch: Partial<Pick<ProjectFileUploadRow, 'received' | 'executable'>>): void {
      db.update(projectFileUploads)
        .set({ ...patch, updated_at: now() })
        .where(eq(projectFileUploads.id, id))
        .run();
    },

    removeUpload(id: string): boolean {
      return db.delete(projectFileUploads).where(eq(projectFileUploads.id, id)).run().changes > 0;
    },

    // ── Copies on nodes ──
    copies(projectId: string): ProjectFileCopyRow[] {
      return db.select().from(projectFileCopies).where(eq(projectFileCopies.project_id, projectId)).all();
    },

    copiesOn(nodeId: string): ProjectFileCopyRow[] {
      return db.select().from(projectFileCopies).where(eq(projectFileCopies.node_id, nodeId)).all();
    },

    copy(projectId: string, nodeId: string): ProjectFileCopyRow | undefined {
      return db
        .select()
        .from(projectFileCopies)
        .where(and(eq(projectFileCopies.project_id, projectId), eq(projectFileCopies.node_id, nodeId)))
        .get();
    },

    putCopy(row: Omit<ProjectFileCopyRow, 'updated_at'>): void {
      const values = { ...row, updated_at: now() };
      db.insert(projectFileCopies)
        .values(values)
        .onConflictDoUpdate({ target: [projectFileCopies.project_id, projectFileCopies.node_id], set: values })
        .run();
    },

    removeCopies(nodeId: string, projectIds: readonly string[]): void {
      if (projectIds.length === 0) return;
      db.delete(projectFileCopies)
        .where(and(eq(projectFileCopies.node_id, nodeId), inArray(projectFileCopies.project_id, [...projectIds])))
        .run();
    },
  };
}

export type ProjectFileRepository = ReturnType<typeof projectFileRepository>;
