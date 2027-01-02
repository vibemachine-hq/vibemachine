import { asc, count, eq, isNull, sql } from 'drizzle-orm';
import { gitProviders, projects, repos } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

/** A configured git provider row (decision 59, task 411). */
export type GitProviderRow = typeof gitProviders.$inferSelect;

export interface GitProviderInput {
  name: string;
  kind: GitProviderRow['kind'];
  url?: string | null;
  owner?: string | null;
  token_secret?: string | null;
  env?: boolean;
}

export type GitProviderUpdate = Partial<Pick<GitProviderRow, 'url' | 'owner' | 'token_secret' | 'env'>>;

export function gitProviderRepository({ db, now }: RepoContext) {
  return {
    list(): GitProviderRow[] {
      return db.select().from(gitProviders).orderBy(asc(gitProviders.created_at), asc(gitProviders.name)).all();
    },

    get(name: string): GitProviderRow | undefined {
      return db.select().from(gitProviders).where(eq(gitProviders.name, name)).get();
    },

    create(input: GitProviderInput): GitProviderRow {
      const at = now();
      return db
        .insert(gitProviders)
        .values({
          name: input.name,
          kind: input.kind,
          url: input.url ?? null,
          owner: input.owner ?? null,
          token_secret: input.token_secret ?? null,
          env: input.env ?? false,
          is_default: false,
          created_at: at,
          updated_at: at,
        })
        .returning()
        .get();
    },

    update(name: string, patch: GitProviderUpdate): GitProviderRow | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(name);
      return db
        .update(gitProviders)
        .set({ ...values, updated_at: now(), ...bump() })
        .where(eq(gitProviders.name, name))
        .returning()
        .get();
    },

    /** Makes `name` the only default. */
    setDefault(name: string): GitProviderRow | undefined {
      return db.transaction((tx) => {
        tx.update(gitProviders)
          .set({ is_default: false })
          .where(sql`${gitProviders.is_default} = 1 AND ${gitProviders.name} <> ${name}`)
          .run();
        return tx
          .update(gitProviders)
          .set({ is_default: true, updated_at: now(), ...bump() })
          .where(eq(gitProviders.name, name))
          .returning()
          .get();
      });
    },

    /** Renames a provider (task VM-46): the row keeps its settings; projects using it follow. */
    rename(from: string, to: string): GitProviderRow | undefined {
      return db.transaction((tx) => {
        const row = tx
          .update(gitProviders)
          .set({ name: to, updated_at: now(), ...bump() })
          .where(eq(gitProviders.name, from))
          .returning()
          .get();
        if (row) {
          tx.update(projects).set({ git_provider: to }).where(eq(projects.git_provider, from)).run();
          tx.update(repos).set({ host: to }).where(eq(repos.host, from)).run();
        }
        return row;
      });
    },

    delete(name: string): boolean {
      return db.delete(gitProviders).where(eq(gitProviders.name, name)).run().changes > 0;
    },

    /**
     * Projects per provider name. The master's internal project (global controller, task 77) is not one of the
     * owner's projects and is left out unless `includeInternal` (VM-421: the count matches the Projects page).
     */
    usage(opts: { includeInternal?: boolean } = {}): Map<string, number> {
      const rows = db
        .select({ name: projects.git_provider, n: count() })
        .from(projects)
        .where(opts.includeInternal ? undefined : eq(projects.internal, false))
        .groupBy(projects.git_provider)
        .all();
      return new Map(rows.filter((r) => r.name !== null).map((r) => [r.name!, r.n]));
    },

    /** Repos hosted on `name` although their project is on another provider (VM-3117). */
    hostedRepos(name: string): { project_id: string; name: string }[] {
      return db
        .select({ project_id: repos.project_id, name: repos.name })
        .from(repos)
        .where(eq(repos.host, name))
        .all();
    },

    /** Records `name` on projects created before providers were configurable (they keep the provider of then). */
    pinUnassignedProjects(name: string): number {
      return db.update(projects).set({ git_provider: name }).where(isNull(projects.git_provider)).run().changes;
    },
  };
}

export type GitProviderRepository = ReturnType<typeof gitProviderRepository>;
