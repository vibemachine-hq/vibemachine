/** Builds and their installations (SPEC §17.47, task VM-3139). */
import { and, asc, desc, eq, inArray, max } from 'drizzle-orm';
import { buildInstalls, builds } from '../schema.js';
import type { RepoContext } from './context.js';

export type BuildRow = typeof builds.$inferSelect;
export type BuildInstallRow = typeof buildInstalls.$inferSelect;
export type BuildInput = Omit<BuildRow, 'id' | 'version' | 'number' | 'created_at'>;

export function buildRepository({ db, newId, now }: RepoContext) {
  const get = (id: string): BuildRow | undefined => db.select().from(builds).where(eq(builds.id, id)).get();
  return {
    get,

    create(input: BuildInput): BuildRow {
      const last = db
        .select({ n: max(builds.number) })
        .from(builds)
        .where(and(eq(builds.project_id, input.project_id), eq(builds.package, input.package)))
        .get();
      return db
        .insert(builds)
        .values({ ...input, id: newId(), number: (last?.n ?? 0) + 1, created_at: now() })
        .returning()
        .get();
    },

    /** Newest first. */
    list(filter: { project_id?: string; package?: string } = {}): BuildRow[] {
      return db
        .select()
        .from(builds)
        .where(
          and(
            filter.project_id ? eq(builds.project_id, filter.project_id) : undefined,
            filter.package ? eq(builds.package, filter.package) : undefined,
          ),
        )
        .orderBy(desc(builds.created_at), desc(builds.id))
        .all();
    },

    update(id: string, patch: Partial<Pick<BuildRow, 'tests' | 'channel' | 'recommended' | 'notes'>>): BuildRow {
      const row = get(id)!;
      return db
        .update(builds)
        .set({ ...patch, version: row.version + 1 })
        .where(eq(builds.id, id))
        .returning()
        .get()!;
    },

    delete(id: string): boolean {
      return db.delete(builds).where(eq(builds.id, id)).run().changes > 0;
    },

    addInstall(
      input: Pick<BuildInstallRow, 'build_id' | 'kind' | 'target' | 'note' | 'by' | 'pipeline_run_id'>,
    ): BuildInstallRow {
      return db
        .insert(buildInstalls)
        .values({ ...input, id: newId(), at: now() })
        .returning()
        .get();
    },

    /** Oldest first. */
    installs(buildIds: readonly string[]): BuildInstallRow[] {
      if (!buildIds.length) return [];
      return db
        .select()
        .from(buildInstalls)
        .where(inArray(buildInstalls.build_id, [...buildIds]))
        .orderBy(asc(buildInstalls.at), asc(buildInstalls.id))
        .all();
    },

    /** Artifacts retention leaves alone: of recommended builds, and of the builds that are installed somewhere now. */
    artifactsInUse(): Set<string> {
      const used = new Set<string>();
      const newest = new Map<string, string>();
      for (const r of db.select().from(builds).where(eq(builds.recommended, true)).all()) {
        if (r.artifact_id) used.add(r.artifact_id);
      }
      const rows = db
        .select({ b: builds, i: buildInstalls })
        .from(buildInstalls)
        .innerJoin(builds, eq(builds.id, buildInstalls.build_id))
        .orderBy(asc(buildInstalls.at), asc(buildInstalls.id))
        .all();
      for (const { b, i } of rows) newest.set(installKey(b, i), b.artifact_id ?? '');
      for (const id of newest.values()) if (id) used.add(id);
      return used;
    },
  };
}

/** What one target holds of one package. */
export const installKey = (
  b: Pick<BuildRow, 'project_id' | 'package'>,
  i: Pick<BuildInstallRow, 'kind' | 'target'>,
): string => JSON.stringify([b.project_id, b.package, i.kind, i.target]);

export type BuildRepository = ReturnType<typeof buildRepository>;
