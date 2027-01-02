import { z } from 'zod';
import { JsonObject, KeyPrefix, NonEmptyString, Slug, Timestamp, Ulid, BodyText, NameText, Version } from './common.js';
import { IMPORT_MAX_FILE_MB_LIMIT } from '../constants.js';
import { named } from './registry.js';
import { ProjectRepoCreate } from './repo.js';

/** SPEC §4.1; `deleted` = in the trash (decision 65, task 452): hidden, restorable until `purge_at`. */
export const PROJECT_STATUSES = ['active', 'paused', 'archived', 'done', 'deleted'] as const;
export const ProjectStatus = named('ProjectStatus', z.enum(PROJECT_STATUSES));
export type ProjectStatus = z.infer<typeof ProjectStatus>;

/** SPEC §17.34: `product` = backlog + autonomous loop; `workshop` = chat-first ad-hoc work, no loop (task 328). */
export const PROJECT_KINDS = ['product', 'workshop'] as const;
export const ProjectKind = named('ProjectKind', z.enum(PROJECT_KINDS));
export type ProjectKind = z.infer<typeof ProjectKind>;

/**
 * Who created a project (task VM-1423): the owner, a controller (`id` = its project id, `global` for the global
 * controller) or a run; projects from before VM-1423 are the owner's unless the activity log names a controller or run.
 */
export const ProjectCreator = z.object({
  kind: z.enum(['owner', 'controller', 'run', 'system']),
  id: z.string().nullable(),
});
export type ProjectCreator = z.infer<typeof ProjectCreator>;

/** The creator an actor string names (`owner`, `controller:global`, `controller:<project>`, `run:<id>`, else system). */
export function projectCreatorOf(actor: string): ProjectCreator {
  if (actor === 'owner') return { kind: 'owner', id: null };
  const [kind, ...rest] = actor.split(':');
  const id = rest.join(':') || null;
  if ((kind === 'controller' || kind === 'run') && id) return { kind, id };
  return { kind: 'system', id: null };
}

/** The actor string of a creator (the inverse of {@link projectCreatorOf}). */
export function projectCreatorActor(c: ProjectCreator): string {
  return c.kind === 'owner' || c.kind === 'system' || !c.id ? c.kind : `${c.kind}:${c.id}`;
}

export const Project = named(
  'Project',
  z.object({
    id: Ulid,
    version: Version,
    slug: Slug,
    /** Immutable; tasks get keys `PREFIX-N`. */
    key_prefix: KeyPrefix,
    name: NonEmptyString,
    description: z.string(),
    status: ProjectStatus,
    /**
     * `workshop` (SPEC §17.34, task 328): the scheduler never starts runs for it (chats and manual runs only); its
     * workspace repo is the folder of files. `POST /projects/:id/promote` turns it into a `product` (one way).
     */
    kind: ProjectKind,
    /**
     * Read-only. A workshop that slept after `workshop.sleep_after_days` without activity (task 441): its sessions
     * ended, its caches are GC candidates; the next run or chat wakes it (null again). Null for awake projects.
     */
    dormant_since: Timestamp.nullable(),
    /** Lower = earlier. */
    priority: z.int(),
    created_at: Timestamp,
    config_overrides: JsonObject,
    definition_of_done: z.string(),
    /**
     * Git provider (name in `GET /git/providers`) the project's repos are hosted with; recorded at creation (the
     * default then) and kept when the default changes (decision 59, task 411).
     */
    git_provider: z.string().nullable(),
    /**
     * Read-only. The master's internal project holding the global controller session (task 77); hidden from
     * `GET /projects`.
     */
    internal: z.boolean(),
    /** Read-only (task VM-1423): who created it; a controller may trash a workshop it created itself. */
    created_by: ProjectCreator,
    /** Read-only (task 452): when the project went to the trash; null otherwise. */
    deleted_at: Timestamp.nullable(),
    /** Read-only (task 452): when the trashed project is purged for good (`trash.retention_days` after deletion). */
    purge_at: Timestamp.nullable(),
  }),
  'A project (SPEC §4.1)',
);
export type Project = z.infer<typeof Project>;

/** `POST /projects` — only `name` is required (owner decision 8). */
export const ProjectCreate = named(
  'ProjectCreate',
  z.object({
    name: NameText,
    description: BodyText.optional(),
    repos: z.array(ProjectRepoCreate).optional(),
    template: z.string().optional(),
    /** Explicit task key prefix; derived from the slug when omitted (SPEC §4.1). */
    key_prefix: KeyPrefix.optional(),
    /** Git provider name (owner only; default: the default provider, decision 59). */
    git_provider: z.string().min(1).max(64).optional(),
    /** Default `product`; `workshop` = chat-first project without the autonomous loop (SPEC §17.34, task 328). */
    kind: ProjectKind.optional(),
    /** Also file the template's sample task, `ready` (VM-1657, guided first run); ignored when it has none. */
    sample_task: z.boolean().optional(),
  }),
);
export type ProjectCreate = z.input<typeof ProjectCreate>;

/** `POST /projects/import-folder` (VM-2833); the body is the archive itself. */
export const FolderImportQuery = named(
  'FolderImportQuery',
  z.object({
    /** Workshop name; default: the archive's folder (required when it holds files instead of one folder). */
    name: NameText.optional(),
    description: z.string().max(2000).optional(),
    /** Files above this many MB are left out (default 10). */
    max_file_mb: z.coerce.number().positive().max(IMPORT_MAX_FILE_MB_LIMIT).optional(),
    git_provider: z.string().min(1).max(64).optional(),
    /** Only check the archive and report; no project, commit or memory entry. */
    dry_run: z.enum(['true', 'false']).optional(),
  }),
);
export type FolderImportQuery = z.output<typeof FolderImportQuery>;

export const FolderImportResult = named(
  'FolderImportResult',
  z.object({
    dry_run: z.boolean(),
    /** The new workshop; null for a dry run. */
    project: Project.nullable(),
    /** The name it has or would get; null when the archive names no folder and the request no name. */
    name: z.string().nullable(),
    /** Files and bytes imported (dry run: that would be). */
    files: z.int().min(0),
    bytes: z.int().min(0),
    /** The first 1000 of them. */
    included: z.array(z.object({ path: z.string(), size: z.int().min(0) })),
    /** How many files and folders were left out, and the first 1000 with the reason (a folder ends in `/`). */
    skipped_count: z.int().min(0),
    skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
  }),
);
export type FolderImportResult = z.infer<typeof FolderImportResult>;

/**
 * `POST /projects/:id/git-provider` (owner, task VM-1355): the project's repos were moved to another provider by hand
 * (mirror → push → change remote, decision 59); this switches the project over to it. Every repo the old provider
 * served must be one the new provider hosts; `dry_run` only reports.
 */
export const ProjectGitProviderMove = named(
  'ProjectGitProviderMove',
  z.object({
    /** A git integration by name or id. */
    provider: z.string().min(1).max(64),
    dry_run: z.boolean().optional(),
  }),
);
export type ProjectGitProviderMove = z.input<typeof ProjectGitProviderMove>;

export const ProjectGitProviderMoveRepo = named(
  'ProjectGitProviderMoveRepo',
  z.object({
    name: z.string(),
    remote: z.string(),
    /** The new provider hosts this remote (checked through its API). */
    hosted: z.boolean(),
    /** Whether the repo had / gets the provider's credential (false for repos with their own credential). */
    provider_access_before: z.boolean(),
    provider_access: z.boolean(),
    /** The owner set the remote (`Repo.remote_trusted`); a hosted repo without it gets no access (VM-2856). */
    remote_trusted: z.boolean().optional(),
    /** The repo's own credential the move takes off: the provider's access replaces it (VM-3178). */
    credential_removed: z.string().optional(),
  }),
);
export type ProjectGitProviderMoveRepo = z.infer<typeof ProjectGitProviderMoveRepo>;

export const ProjectGitProviderMoveResult = named(
  'ProjectGitProviderMoveResult',
  z.object({
    dry_run: z.boolean(),
    from: z.string(),
    to: z.string(),
    repos: z.array(ProjectGitProviderMoveRepo),
    /** Repos the old provider served that the new one does not host: the move is refused while there are any. */
    blocking: z.array(z.string()),
    /** Pull request and issue links of the old provider dropped (their numbers mean other objects on the new one). */
    links_removed: z.int(),
    project: Project,
  }),
);
export type ProjectGitProviderMoveResult = z.infer<typeof ProjectGitProviderMoveResult>;

/** `PATCH /projects/:id` — the slug is immutable. */
export const ProjectPatch = named(
  'ProjectPatch',
  z
    .object({
      name: NameText,
      description: BodyText,
      priority: z.int(),
      definition_of_done: BodyText,
      /** Not patchable (task 415): a project keeps the provider it was created with (decision 59). */
      git_provider: z.never({
        error: 'the git provider is not patched: move the repos, then POST /projects/:id/git-provider',
      }),
    })
    .partial(),
);
export type ProjectPatch = z.input<typeof ProjectPatch>;

/** Status actions: `POST /projects/:id/<action>`. */
export const PROJECT_ACTIONS = ['pause', 'resume', 'archive', 'done'] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

/** What deleting a project removes (decision 65, task 452): `GET /projects/:id/deletion-plan`, stored on delete. */
export const DeletionPlanRepo = named(
  'DeletionPlanRepo',
  z.object({
    id: Ulid,
    name: z.string(),
    remote: z.string(),
    /**
     * `delete`: a repo VibeMachine created on its git provider, removed at purge (unless kept); `keep`: such a repo
     * the owner keeps; `unlink`: an external remote (generic URL, owner-set remote, reference) — never deleted.
     */
    action: z.enum(['delete', 'keep', 'unlink']),
    /** Provider repo name for `delete`/`keep`. */
    provider_repo: z.string().nullable(),
  }),
);
export type DeletionPlanRepo = z.infer<typeof DeletionPlanRepo>;

export const DeletionPlan = named(
  'DeletionPlan',
  z.object({
    project_id: Ulid,
    slug: z.string(),
    name: z.string(),
    repos: z.array(DeletionPlanRepo),
    /** Rows removed from the master database, by kind. */
    db: z.record(z.string(), z.int().nonnegative()),
    /** Secrets used only by this project (removed) — names only. */
    secrets: z.array(z.string()),
    /** Node data removed on every node: workspaces, mirrors, caches, browser profiles, Nix profile, containers. */
    node_data: z.array(z.string()),
    retention_days: z.int().positive(),
    /** Live runs that block the deletion until they end. */
    live_runs: z.int().nonnegative(),
  }),
  'What deleting a project removes (decision 65)',
);
export type DeletionPlan = z.infer<typeof DeletionPlan>;

/** `DELETE /projects/:id` — `confirm` must be the project's slug or name (typed by the owner). */
export const ProjectDelete = named(
  'ProjectDelete',
  z.object({
    confirm: z.string().min(1).max(200),
    /** Names of VibeMachine-created repos to keep on the git provider (default: all are deleted at purge). */
    keep_repos: z.array(z.string().min(1).max(100)).max(100).optional(),
  }),
);
export type ProjectDelete = z.input<typeof ProjectDelete>;

/** What a project uses that this master lacks (task VM-1517): its runs are held until all exist. */
export const ProjectSecretNeed = named(
  'ProjectSecretNeed',
  z.object({
    /** A vault secret name, or a git provider's name (`kind: git_provider`). */
    name: z.string(),
    kind: z.enum(['secret', 'git_provider']),
    /** Where it is used: `repo app`, `mirror gh of repo app`, `setting …`, `MCP server …`, `automation …`. */
    where: z.array(z.string()),
  }),
);
export type ProjectSecretNeed = z.infer<typeof ProjectSecretNeed>;

/** `GET /projects/:id/secret-needs` */
export const ProjectSecretNeeds = named(
  'ProjectSecretNeeds',
  z.object({
    missing: z.array(ProjectSecretNeed),
    /** The message a run start is refused with (409 `needs_secrets`); null = runs are not held. */
    hold: z.string().nullable(),
  }),
);
export type ProjectSecretNeeds = z.infer<typeof ProjectSecretNeeds>;
