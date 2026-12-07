import type { Diagnosis, DiagnosisStatus } from '@vibem/shared';
import { and, desc, eq, gte } from 'drizzle-orm';
import { diagnoses } from '../schema.js';
import type { RepoContext } from './context.js';

/** `at`: the service's clock (created and last seen). */
export type DiagnosisInput = Omit<Diagnosis, 'id' | 'created_at' | 'last_seen_at' | 'done_at'> & { at?: string };
export type DiagnosisPatch = Partial<Omit<Diagnosis, 'id' | 'project_id' | 'created_at'>>;

/** Failure diagnoses (task VM-1022): one row per cause and day; they go with their project (FK cascade). */
export function diagnosisRepository({ db, newId, now }: RepoContext) {
  return {
    create({ at = now(), ...input }: DiagnosisInput): Diagnosis {
      return db
        .insert(diagnoses)
        .values({ ...input, id: newId(), created_at: at, last_seen_at: at, done_at: null })
        .returning()
        .get() as Diagnosis;
    },

    get(id: string): Diagnosis | undefined {
      return db.select().from(diagnoses).where(eq(diagnoses.id, id)).get() as Diagnosis | undefined;
    },

    /** The newest diagnosis of a cause seen since `since`, if any. */
    latestOfCause(projectId: string, cause: string, since: string): Diagnosis | undefined {
      return db
        .select()
        .from(diagnoses)
        .where(and(eq(diagnoses.project_id, projectId), eq(diagnoses.cause, cause), gte(diagnoses.last_seen_at, since)))
        .orderBy(desc(diagnoses.last_seen_at))
        .limit(1)
        .get() as Diagnosis | undefined;
    },

    /** Newest first; `status`, `since` (created at or after) and `limit` filter. */
    list(projectId: string, filter: { status?: DiagnosisStatus; since?: string; limit?: number } = {}): Diagnosis[] {
      return db
        .select()
        .from(diagnoses)
        .where(
          and(
            eq(diagnoses.project_id, projectId),
            filter.status ? eq(diagnoses.status, filter.status) : undefined,
            filter.since ? gte(diagnoses.created_at, filter.since) : undefined,
          ),
        )
        .orderBy(desc(diagnoses.created_at), desc(diagnoses.id))
        .limit(filter.limit ?? 100)
        .all() as Diagnosis[];
    },

    update(id: string, patch: DiagnosisPatch): Diagnosis | undefined {
      return db.update(diagnoses).set(patch).where(eq(diagnoses.id, id)).returning().get() as Diagnosis | undefined;
    },
  };
}

export type DiagnosisRepository = ReturnType<typeof diagnosisRepository>;
