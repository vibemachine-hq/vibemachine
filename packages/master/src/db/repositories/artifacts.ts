/** SPEC §17.5 `artifacts` (task 155). */
import {
  MEDIA_EXTENSIONS,
  MEDIA_TYPES,
  type Artifact,
  type ArtifactKind,
  type GalleryItem,
  type GallerySource,
  type MediaType,
} from '@vibem/shared';
import { and, asc, desc, eq, getTableColumns, gte, inArray, lt, lte, ne, or, sql } from 'drizzle-orm';
import { artifacts, projects, runs } from '../schema.js';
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

export interface GalleryFilter {
  /** One project; without it every project that is not in the trash. */
  project_id?: string | undefined;
  media?: readonly MediaType[] | undefined;
  source?: readonly GallerySource[] | undefined;
  task_id?: string | undefined;
  /** A run id or its end. */
  run?: string | undefined;
  /** Part of the name. */
  name?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  /** The last item of the page before: `[created_at, id]`. */
  after?: readonly [string, string] | undefined;
  limit: number;
}

const mime = sql`lower(${artifacts.mime})`;
const nameEnds = (type: MediaType) =>
  sql.join(
    MEDIA_EXTENSIONS[type].map((ext) => sql`${artifacts.name} LIKE ${`%.${ext}`}`),
    sql` OR `,
  );
const mimeIs: Record<MediaType, ReturnType<typeof sql>> = {
  image: sql`${mime} LIKE 'image/%'`,
  video: sql`${mime} LIKE 'video/%'`,
  audio: sql`${mime} LIKE 'audio/%'`,
  pdf: sql`${mime} LIKE 'application/pdf%'`,
};
/** The media type of a row, null for any other file; the extension counts only for a file of no known type. */
const mediaOf = sql<MediaType | null>`CASE ${sql.join(
  [
    ...MEDIA_TYPES.map((t) => sql`WHEN ${mimeIs[t]} THEN ${t}`),
    sql`WHEN ${mime} NOT LIKE 'application/octet-stream%' THEN NULL`,
    ...MEDIA_TYPES.map((t) => sql`WHEN ${nameEnds(t)} THEN ${t}`),
  ],
  sql` `,
)} END`;
const sourceOf = sql<GallerySource>`CASE WHEN ${artifacts.run_id} IS NULL THEN 'task' WHEN ${runs.mode} IN ('chat', 'controller') THEN 'chat' ELSE 'run' END`;
/** `text` for a LIKE pattern with `ESCAPE '\\'`. */
const likeText = (text: string) => text.replace(/[\\%_]/g, '\\$&');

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

    /** The gallery (task VM-3126): media files with their run and project, newest first, paged in the database. */
    gallery(f: GalleryFilter): Omit<GalleryItem, 'tasks'>[] {
      const where = and(
        f.project_id ? eq(artifacts.project_id, f.project_id) : ne(projects.status, 'deleted'),
        f.media ? inArray(mediaOf, [...f.media]) : sql`${mediaOf} IS NOT NULL`,
        f.source ? inArray(sourceOf, [...f.source]) : undefined,
        f.task_id ? sql`EXISTS (SELECT 1 FROM json_each(${artifacts.task_ids}) WHERE value = ${f.task_id})` : undefined,
        f.run ? sql`${artifacts.run_id} LIKE ${`%${likeText(f.run)}`} ESCAPE '\\'` : undefined,
        f.name ? sql`vibem_contains(${artifacts.name}, ${f.name})` : undefined,
        f.since ? gte(artifacts.created_at, f.since) : undefined,
        f.until ? lt(artifacts.created_at, f.until) : undefined,
        f.after
          ? or(
              lt(artifacts.created_at, f.after[0]),
              and(eq(artifacts.created_at, f.after[0]), lt(artifacts.id, f.after[1])),
            )
          : undefined,
      );
      return db
        .select({
          artifact: getTableColumns(artifacts),
          media: mediaOf,
          source: sourceOf,
          project: { slug: projects.slug, name: projects.name, internal: projects.internal },
          run: { id: runs.id, mode: runs.mode, chat_id: runs.chat_id },
        })
        .from(artifacts)
        .innerJoin(projects, eq(projects.id, artifacts.project_id))
        .leftJoin(runs, eq(runs.id, artifacts.run_id))
        .where(where)
        .orderBy(desc(artifacts.created_at), desc(artifacts.id))
        .limit(f.limit)
        .all()
        .map(({ artifact, media, ...rest }) => ({ ...publicFields(artifact), media: media!, ...rest }));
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
