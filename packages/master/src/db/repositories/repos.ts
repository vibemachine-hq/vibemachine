import {
  DEFAULT_AGENT_BRANCH_PATTERN,
  type Repo,
  type RepoIntegration,
  type RepoMirror,
  type RepoRole,
} from '@vibem/shared';
import { and, asc, eq } from 'drizzle-orm';
import { repos } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

export interface RepoInput {
  project_id: string;
  name: string;
  role?: RepoRole;
  remote?: string;
  /** Git provider hosting it, when not the project's (VM-3117). */
  host?: string | null;
  /** Default: "." for the workspace repo, the repo name otherwise. */
  path?: string;
  default_branch?: string;
  /** Default: true for `reference` repos. */
  readonly?: boolean;
  push_allow?: string[];
  push_deny?: string[];
  agent_branch_pattern?: string;
  /** Default: `default_branch`. */
  merge_to?: string;
  /** Vault secret of a generic remote's credential (task 332). */
  credential?: string | null;
  mirrors?: RepoMirrorInput[];
  /** Git-provider access for the project's runs (task 414); default false. */
  provider_access?: boolean;
  /** The owner (or provisioning) set the remote (VM-2270); default: as `provider_access`. */
  remote_trusted?: boolean;
  /** The owner set the name (VM-2272); default false. */
  name_trusted?: boolean;
  /** Default `direct` (task VM-21). */
  integration?: RepoIntegration;
  issue_sync?: boolean;
}

/** A mirror as given (defaults not applied yet). */
export type RepoMirrorInput = Pick<RepoMirror, 'name' | 'url'> &
  Partial<Pick<RepoMirror, 'credential' | 'auto' | 'public' | 'force'>>;

/** Mirrors with their defaults (`credential` null, `auto` false; only a private mirror stores `public`, VM-1365). */
export function normalizeMirrors(mirrors: readonly RepoMirrorInput[]): RepoMirror[] {
  return mirrors.map((m) => ({
    name: m.name,
    url: m.url,
    credential: m.credential ?? null,
    auto: m.auto ?? false,
    ...(m.public === false ? { public: false } : {}),
    ...(m.force === true ? { force: true } : {}),
  }));
}

export type RepoUpdate = Partial<Omit<Repo, 'id' | 'project_id' | 'role' | 'mirrors'>> & {
  mirrors?: RepoMirrorInput[];
};

export function repoRepository({ db, newId }: RepoContext) {
  return {
    create(input: RepoInput): Repo {
      const role = input.role ?? 'code';
      const defaultBranch = input.default_branch ?? 'main';
      return db
        .insert(repos)
        .values({
          id: newId(),
          project_id: input.project_id,
          name: input.name,
          role,
          remote: input.remote ?? '',
          host: input.host ?? null,
          path: input.path ?? (role === 'workspace' ? '.' : input.name),
          default_branch: defaultBranch,
          readonly: input.readonly ?? role === 'reference',
          push_allow: input.push_allow ?? [],
          push_deny: input.push_deny ?? [],
          agent_branch_pattern: input.agent_branch_pattern ?? DEFAULT_AGENT_BRANCH_PATTERN,
          merge_to: input.merge_to ?? defaultBranch,
          credential: input.credential ?? null,
          mirrors: normalizeMirrors(input.mirrors ?? []),
          provider_access: input.provider_access ?? false,
          remote_trusted: input.remote_trusted ?? input.provider_access ?? false,
          name_trusted: input.name_trusted ?? false,
          integration: input.integration ?? 'direct',
          issue_sync: input.issue_sync ?? false,
        })
        .returning()
        .get();
    },

    get(id: string): Repo | undefined {
      return db.select().from(repos).where(eq(repos.id, id)).get();
    },

    getByName(projectId: string, name: string): Repo | undefined {
      return db
        .select()
        .from(repos)
        .where(and(eq(repos.project_id, projectId), eq(repos.name, name)))
        .get();
    },

    /** Repos of a project, the workspace repo first. */
    list(projectId: string): Repo[] {
      return db
        .select()
        .from(repos)
        .where(eq(repos.project_id, projectId))
        .all()
        .sort(
          (a, b) => Number(b.role === 'workspace') - Number(a.role === 'workspace') || a.name.localeCompare(b.name),
        );
    },

    listAll(): Repo[] {
      return db.select().from(repos).orderBy(asc(repos.project_id), asc(repos.name)).all();
    },

    update(id: string, patch: RepoUpdate): Repo | undefined {
      const { mirrors, ...rest } = patch;
      const values = defined({ ...rest, ...(mirrors ? { mirrors: normalizeMirrors(mirrors) } : {}) });
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(repos)
        .set({ ...values, ...bump() })
        .where(eq(repos.id, id))
        .returning()
        .get();
    },

    /** Repos on the git host `name` although their project is on another one (VM-3117). */
    onHost(name: string): Repo[] {
      return db.select().from(repos).where(eq(repos.host, name)).orderBy(asc(repos.project_id), asc(repos.name)).all();
    },

    /** The git host was renamed. */
    renameHost(from: string, to: string): void {
      db.update(repos).set({ host: to }).where(eq(repos.host, from)).run();
    },

    delete(id: string): boolean {
      return db.delete(repos).where(eq(repos.id, id)).run().changes > 0;
    },
  };
}

export type RepoRepository = ReturnType<typeof repoRepository>;
