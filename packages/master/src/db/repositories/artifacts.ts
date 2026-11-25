/** SPEC §17.5 `artifacts` (task 155). */
import type { Artifact, ArtifactKind } from '@vibem/shared';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { artifacts } from '../schema.js';
import type { RepoContext } from './context.js';

export interface ArtifactInput {
  id?: string;
  project_id: string;
  run_id: string | null;
  task_ids: string[];
  kind: ArtifactKind;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  store_ref: string;
  created_by: string;
  expires_at: string;
}

/** The stored row: the entity plus where its content lives. */
export type ArtifactRecord = Artifact & { store_ref: string };

const publicFields = ({ store_ref: _ref, ...rest }: ArtifactRecord): Artifact => rest;

export function artifactRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: ArtifactInput): ArtifactRecord {
      return db
        .insert(artifacts)
        .values({ ...input, id: input.id ?? newId(), created_at: now() })
        .returning()
        .get();
    },

    get(id: string): ArtifactRecord | undefined {
      return db.select().from(artifacts).where(eq(artifacts.id, id)).get();
    },

    list(filter: { project_id?: string; run_id?: string } = {}): Artifact[] {
      const where = and(
        filter.project_id ? eq(artifacts.project_id, filter.project_id) : undefined,
        filter.run_id ? eq(artifacts.run_id, filter.run_id) : undefined,
      );
      return db.select().from(artifacts).where(where).orderBy(asc(artifacts.created_at)).all().map(publicFields);
    },

    /** Bytes the run's artifacts take. */
    runBytes(runId: string): number {
      const row = db
        .select({ total: sql<number>`coalesce(sum(${artifacts.size}), 0)` })
        .from(artifacts)
        .where(eq(artifacts.run_id, runId))
        .get();
      return Number(row?.total ?? 0);
    },

    /** Artifacts whose retention ended at `at` (oldest first). */
    expired(at: string, limit = 500): ArtifactRecord[] {
      return db
        .select()
        .from(artifacts)
        .where(lte(artifacts.expires_at, at))
        .orderBy(asc(artifacts.expires_at))
        .limit(limit)
        .all();
    },

    delete(id: string): boolean {
      return db.delete(artifacts).where(eq(artifacts.id, id)).run().changes > 0;
    },

    publicFields,
  };
}

export type ArtifactRepository = ReturnType<typeof artifactRepository>;
