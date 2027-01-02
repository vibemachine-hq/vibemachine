import type { JsonObject, Project, ProjectCreator, ProjectKind, ProjectStatus } from '@vibem/shared';
import { asc, count, eq, isNull, or, sql } from 'drizzle-orm';
import { deriveKeyPrefix, KEY_PREFIX_PATTERN, uniqueKeyPrefix } from '../keys.js';
import { projects, type ProjectDeletionRecord } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

/** Project as stored (= the API shape, including the immutable task key prefix). */
export type ProjectRecord = Project;

export interface ProjectInput {
  slug: string;
  name: string;
  description?: string;
  status?: ProjectStatus;
  /** Default `product` (task 328). */
  kind?: ProjectKind;
  priority?: number;
  config_overrides?: JsonObject;
  definition_of_done?: string;
  /** Explicit task key prefix; derived from the slug when omitted (see `deriveKeyPrefix`). */
  key_prefix?: string;
  /** Git provider name (task 411). */
  git_provider?: string | null;
  /** The master's internal project (task 77). */
  internal?: boolean;
  /** Who creates it (task VM-1423); default the owner. */
  created_by?: ProjectCreator;
}

/** The slug and key prefix are immutable. */
export type ProjectUpdate = Partial<
  Pick<
    Project,
    | 'name'
    | 'description'
    | 'status'
    | 'kind'
    | 'dormant_since'
    | 'priority'
    | 'config_overrides'
    | 'definition_of_done'
    | 'deleted_at'
    | 'purge_at'
    | 'git_provider'
  >
> & { deletion?: ProjectDeletionRecord | null };

export interface ProjectListFilter {
  status?: ProjectStatus;
}

function toRecord(row: typeof projects.$inferSelect): ProjectRecord {
  const { task_counter: _counter, deletion: _deletion, ...rest } = row;
  return rest;
}

export function projectRepository({ db, newId, now, history }: RepoContext) {
  // Per-request lookups (path params, controller tokens) as prepared statements (task 340, like tasks in 295).
  // Prepared on first use: a database still at an older schema (migration tests) can open the repositories.
  const prepareById = () =>
    db
      .select()
      .from(projects)
      .where(eq(projects.id, sql.placeholder('id')))
      .prepare();
  const prepareByRef = () =>
    db
      .select()
      .from(projects)
      .where(or(eq(projects.id, sql.placeholder('ref')), eq(projects.slug, sql.placeholder('ref'))))
      .prepare();
  let byIdStmt: ReturnType<typeof prepareById> | undefined;
  let byRefStmt: ReturnType<typeof prepareByRef> | undefined;
  const record = (p: ProjectRecord, op: 'create' | 'update' | 'delete', version = p.version, reason?: string) =>
    history?.({
      entity: 'project',
      entity_id: p.id,
      project_id: p.id,
      version,
      op,
      data: p,
      ...(reason ? { reason } : {}),
    });
  return {
    create(input: ProjectInput): ProjectRecord {
      return db.transaction((tx) => {
        let keyPrefix: string;
        if (input.key_prefix !== undefined) {
          if (!KEY_PREFIX_PATTERN.test(input.key_prefix)) throw new Error(`invalid key prefix "${input.key_prefix}"`);
          keyPrefix = input.key_prefix;
        } else {
          const taken = new Set(
            tx
              .select({ p: projects.key_prefix })
              .from(projects)
              .all()
              .map((r) => r.p),
          );
          keyPrefix = uniqueKeyPrefix(deriveKeyPrefix(input.slug, input.name), taken);
        }
        const row = tx
          .insert(projects)
          .values({
            id: newId(),
            slug: input.slug,
            key_prefix: keyPrefix,
            name: input.name,
            description: input.description ?? '',
            status: input.status ?? 'active',
            kind: input.kind ?? 'product',
            priority: input.priority ?? 0,
            created_at: now(),
            config_overrides: input.config_overrides ?? {},
            definition_of_done: input.definition_of_done ?? '',
            git_provider: input.git_provider ?? null,
            internal: input.internal ?? false,
            created_by: input.created_by ?? { kind: 'owner', id: null },
          })
          .returning()
          .get();
        const project = toRecord(row);
        record(project, 'create');
        return project;
      });
    },

    get(id: string): ProjectRecord | undefined {
      const row = (byIdStmt ??= prepareById()).get({ id });
      return row && toRecord(row);
    },

    getBySlug(slug: string): ProjectRecord | undefined {
      const row = db.select().from(projects).where(eq(projects.slug, slug)).get();
      return row && toRecord(row);
    },

    /** Path parameter lookup: ULID or slug (API.md conventions). */
    resolve(ref: string): ProjectRecord | undefined {
      const row = (byRefStmt ??= prepareByRef()).get({ ref });
      return row && toRecord(row);
    },

    /** Ordered by priority (lower first), then age. */
    list(filter: ProjectListFilter = {}): ProjectRecord[] {
      return db
        .select()
        .from(projects)
        .where(filter.status ? eq(projects.status, filter.status) : undefined)
        .orderBy(asc(projects.priority), asc(projects.created_at), asc(projects.id))
        .all()
        .map(toRecord);
    },

    update(id: string, patch: ProjectUpdate, reason?: string): ProjectRecord | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      const row = db
        .update(projects)
        .set({ ...values, ...bump() })
        .where(eq(projects.id, id))
        .returning()
        .get();
      if (!row) return undefined;
      const project = toRecord(row);
      record(project, 'update', project.version, reason);
      return project;
    },

    /** Every project on this git provider or integration, trashed and internal ones too. */
    onGitProvider(name: string): ProjectRecord[] {
      return db.select().from(projects).where(eq(projects.git_provider, name)).all().map(toRecord);
    },

    /**
     * Projects per git host. The master's internal project (global controller, task 77) is not one of the owner's
     * projects and is left out (VM-421: the count matches the Projects page).
     */
    gitProviderUsage(): Map<string, number> {
      const rows = db
        .select({ name: projects.git_provider, n: count() })
        .from(projects)
        .where(eq(projects.internal, false))
        .groupBy(projects.git_provider)
        .all();
      return new Map(rows.filter((r) => r.name !== null).map((r) => [r.name!, r.n]));
    },

    /** Records `name` on projects created before git hosts were configurable (they keep the host of then). */
    pinUnassignedGitProvider(name: string): void {
      db.update(projects).set({ git_provider: name }).where(isNull(projects.git_provider)).run();
    },

    /** The git integration was renamed (VM-3178): its projects follow. */
    renameGitProvider(from: string, to: string): void {
      db.update(projects).set({ git_provider: to }).where(eq(projects.git_provider, from)).run();
    },

    /** The deletion record of a trashed project (task 452). */
    deletion(id: string): ProjectDeletionRecord | null {
      return db.select({ d: projects.deletion }).from(projects).where(eq(projects.id, id)).get()?.d ?? null;
    },

    /** Deletes the project and (FK cascade) its repos, milestones, tasks, runs, inbox items, memory, prompts. */
    delete(id: string): boolean {
      const project = this.get(id);
      if (project) record(project, 'delete', project.version + 1);
      return db.delete(projects).where(eq(projects.id, id)).run().changes > 0;
    },
  };
}

export type ProjectRepository = ReturnType<typeof projectRepository>;
