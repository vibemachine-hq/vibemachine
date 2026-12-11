import { z } from 'zod';
import type { JsonObject } from './common.js';
import { KeyPrefix, NameText, QueryFlag, Timestamp } from './common.js';
import { named } from './registry.js';
import { Project } from './project.js';

/**
 * Project export / import (SPEC §17.16, task VM-23). An archive is one JSON document: the project row and one array of
 * rows per entity type. Rows are the master's database rows, whose column names are the API field names (the same
 * serialisation as entities in API responses and outbox payloads); ids are the source's and are replaced on import.
 * Secret values are never included — only the names of the secrets the project uses.
 */
export const PROJECT_ARCHIVE_FORMAT = 'vibem-project-archive';
export const PROJECT_ARCHIVE_VERSION = 1;
/** Largest archive `POST /projects/import` accepts. */
export const PROJECT_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

/** Entity arrays of an archive, in import order. */
export const PROJECT_ARCHIVE_ENTITIES = [
  'repos',
  'milestones',
  'tasks',
  'lanes',
  'memories',
  'prompts',
  'prompt_versions',
  'skills',
  'mcp_servers',
  'automations',
  'runbooks',
  'schedules',
  'pause_points',
  /** Task notes (task VM-1541), each with its task. */
  'task_notes',
  /** Project pipelines (VM-1541): definitions with their secret names; their runs stay on the source. */
  'pipelines',
  /** Pending follow-ups (VM-1541); `answered:` ones wait for an inbox item that stays on the source. */
  'followups',
  /** Pull requests and synced issues (VM-1541); imported only for repos that stay linked to the same remote. */
  'git_links',
  'history',
  /** With `artifacts`: the manifest (metadata only, the content stays on the source). Not imported. */
  'artifacts',
  /** With `transcripts`: finished runs of the project, each with its transcript entries. */
  'runs',
] as const;
export type ProjectArchiveEntity = (typeof PROJECT_ARCHIVE_ENTITIES)[number];

/**
 * Parts an export can pick (task VM-1487; default all). Repos always travel (a new project needs them). `settings` =
 * the project's config and definition of done with its runbooks, schedules and pause points; `tasks` = tasks with their
 * notes, follow-ups and pull request / issue links (and the milestones they use, even without `milestones`).
 */
export const PROJECT_ARCHIVE_PARTS = [
  'settings',
  'prompts',
  'skills',
  'mcp',
  'automations',
  'pipelines',
  'lanes',
  'milestones',
  'tasks',
  'memory',
  'history',
] as const;
export const ProjectArchivePart = z.enum(PROJECT_ARCHIVE_PARTS);
export type ProjectArchivePart = z.infer<typeof ProjectArchivePart>;

/** Entities of each part (VM-1487); `repos`, `artifacts` and `runs` follow their own options. */
export const PROJECT_ARCHIVE_PART_ENTITIES: Record<ProjectArchivePart, readonly ProjectArchiveEntity[]> = {
  settings: ['runbooks', 'schedules', 'pause_points'],
  prompts: ['prompts', 'prompt_versions'],
  skills: ['skills'],
  mcp: ['mcp_servers'],
  automations: ['automations'],
  pipelines: ['pipelines'],
  lanes: ['lanes'],
  milestones: ['milestones'],
  tasks: ['tasks', 'task_notes', 'followups', 'git_links'],
  memory: ['memories'],
  history: ['history'],
};

/** `settings,prompts` → the parts; throws on an unknown one. */
export function parseArchiveParts(list: string): ProjectArchivePart[] {
  const out: ProjectArchivePart[] = [];
  for (const raw of list.split(',')) {
    const p = raw.trim();
    if (!p) continue;
    const part = ProjectArchivePart.safeParse(p);
    if (!part.success) throw new Error(`unknown part ${p} (parts: ${PROJECT_ARCHIVE_PARTS.join(', ')})`);
    if (!out.includes(part.data)) out.push(part.data);
  }
  return out;
}

const Row = z.record(z.string(), z.unknown());
const Rows = z.array(Row);

/** A secret the project uses: its name only. */
export const ProjectArchiveSecret = named(
  'ProjectArchiveSecret',
  z.object({
    name: z.string(),
    /** Where it is used: `project` (scoped to the project), credentials, `reference`. */
    used_as: z.array(z.enum(['project', 'repo_credential', 'mirror_credential', 'reference'])),
    /** Where exactly (task VM-1519): `repo app`, `mirror gh of repo app`, `mcp_servers search`, `project config`, … */
    where: z.array(z.string()).optional(),
  }),
);
export type ProjectArchiveSecret = z.infer<typeof ProjectArchiveSecret>;

/**
 * Git history of one repo the source's provider hosted (task VM-774, `?repos`): a `git bundle` of its branches and
 * tags, base64-encoded. Import pushes it into the repo provisioned for it instead of seeding the template.
 */
export const ProjectArchiveBundle = named(
  'ProjectArchiveBundle',
  z.object({
    repo: z.string(),
    /** The bundled refs (`refs/heads/main`, `refs/tags/v1`, …). */
    refs: z.array(z.string()),
    /** Size of the bundle (before base64). */
    bytes: z.int().nonnegative(),
    /** The bundle, base64. */
    data: z.string(),
  }),
);
export type ProjectArchiveBundle = z.infer<typeof ProjectArchiveBundle>;

/**
 * Most repo history one archive carries (bundles before base64): base64 grows it by a third, and the whole archive must
 * stay under the import's body limit with room for the rows.
 */
export const PROJECT_ARCHIVE_HISTORY_MAX_BYTES = 40 * 1024 * 1024;

export const ProjectArchive = named(
  'ProjectArchive',
  z.object({
    format: z.literal(PROJECT_ARCHIVE_FORMAT),
    format_version: z.literal(PROJECT_ARCHIVE_VERSION),
    exported_at: Timestamp,
    source: z.object({
      /** Master version that wrote it. */
      version: z.string(),
      /** Newest database migration of the source (rows follow that schema). */
      migration: z.string().nullable(),
      project_id: z.string(),
      slug: z.string(),
      key_prefix: z.string(),
      git_provider: z.string().nullable(),
      /**
       * Kind of that provider (`builtin`, `gitea`, `github`, …; task VM-1519): only repos of the built-in git are
       * bundled and provisioned anew on import; an external provider's repos are connected again by URL. Absent in
       * older archives: their provider-hosted repos are provisioned anew as before.
       */
      git_provider_kind: z.string().nullable().optional(),
      /**
       * The master's internal project (the global controller's workspace, task VM-1542): import fills this master's
       * internal project instead of creating one. Absent = an ordinary project.
       */
      internal: z.boolean().optional(),
    }),
    options: z.object({
      artifacts: z.boolean(),
      transcripts: z.boolean(),
      repos: z.boolean().optional(),
      /** Only the open tasks (not done, verified or cancelled; VM-1487). */
      open_tasks: z.boolean().optional(),
    }),
    /** The parts it holds (VM-1487); absent = every part (older archives). */
    parts: z.array(ProjectArchivePart).optional(),
    project: Row,
    entities: z
      .object(
        Object.fromEntries(PROJECT_ARCHIVE_ENTITIES.map((e) => [e, Rows.default([])])) as {
          [K in ProjectArchiveEntity]: z.ZodDefault<typeof Rows>;
        },
      )
      .extend({
        /** Removed (VM-991): an archive with environments is refused instead of dropping them silently. */
        environments: z
          .array(Row)
          .max(0, 'environments were removed (VM-991): import into the previous version and convert them to pipelines')
          .optional(),
      }),
    secrets: z.array(ProjectArchiveSecret),
    /** Global MCP servers and skills the project's config names (refs only; the target needs its own). */
    refs: z.object({ mcp_servers: z.array(z.string()), skills: z.array(z.string()) }),
    counts: z.record(z.string(), z.int().nonnegative()),
    /** Git history of the provider-hosted repos (task VM-774; only with `?repos`). */
    git_bundles: z.array(ProjectArchiveBundle).optional(),
  }),
  'A project export (SPEC §17.16)',
);
export type ProjectArchive = z.infer<typeof ProjectArchive>;

/** `GET /projects/:id/export` */
export const ProjectExportQuery = z.object({
  /** Add the artifact manifest (metadata, no content). */
  artifacts: QueryFlag.optional(),
  /** Add the finished runs with their transcripts. */
  transcripts: QueryFlag.optional(),
  /** Add the git history (bundles) of the repos the provider hosts (task VM-774). */
  repos: QueryFlag.optional(),
  /** Only these parts, comma-separated (VM-1487; default all). */
  only: z.string().max(400).optional(),
  /** Every part but these, comma-separated (VM-1487). */
  skip: z.string().max(400).optional(),
  /** Only the open tasks (VM-1487). */
  open_tasks: QueryFlag.optional(),
});

/** `POST /projects/import` */
export const ProjectImport = named(
  'ProjectImport',
  z.object({
    archive: ProjectArchive,
    /** Name of the new project (default: the archived one; the slug is derived and made unique). */
    name: NameText.optional(),
    /** Key prefix (default: the archived one when it is free here, else derived from the name). */
    key_prefix: KeyPrefix.optional(),
    /** Git provider hosting its repos (default: the default provider). */
    git_provider: z.string().optional(),
    /** Remote per repo name, replacing the archived one (e.g. where the owner pushed the repo's history). */
    remotes: z.record(z.string(), z.string()).optional(),
    /** Only check the archive and report the plan; nothing is created. */
    dry_run: z.boolean().optional(),
    /**
     * Into this existing project (id or slug) instead of a new one (VM-1487): its repos stay; config merges (or, with
     * `settings: replace`, is replaced); rows whose name or key it has are kept; tasks and memory with a title it has
     * are skipped; the rest is added with new keys.
     */
    into: z.string().min(1).max(200).optional(),
    /** How the archived config meets the existing project's (`into`): `merge` (default; the archive wins per key) or `replace`. */
    settings: z.enum(['merge', 'replace']).optional(),
  }),
);
export type ProjectImport = z.input<typeof ProjectImport>;

export const ProjectImportRepo = named(
  'ProjectImportRepo',
  z.object({
    name: z.string(),
    role: z.string(),
    /**
     * `provisioned`: the archived repo was hosted by the source's built-in git (or, in older archives, any provider);
     * a new one is created on the target's provider — filled from its bundle (`history`) or, without one, the
     * workspace seeded from the template. `kept`: connected again to its remote (an external remote or a repo of an
     * external git provider such as GitHub or Gitea, task VM-1519). `remote`: the remote given in `remotes`.
     * `internal` (task VM-1542): the internal project's own workspace repo here takes the archived history (its
     * branches and tags replace the ones there); `skipped`: an archived repo the internal project has no place for.
     */
    action: z.enum(['provisioned', 'kept', 'remote', 'internal', 'skipped']),
    remote: z.string().nullable(),
    /** A provisioned repo that gets the archive's git history (task VM-774) instead of the template seed. */
    history: z.boolean().optional(),
  }),
);

export const ProjectImportResult = named(
  'ProjectImportResult',
  z.object({
    dry_run: z.boolean(),
    /** The new project (null on a dry run). */
    project: Project.nullable(),
    /** Imported rows per entity type (on a dry run: what would be imported). */
    counts: z.record(z.string(), z.int().nonnegative()),
    repos: z.array(ProjectImportRepo),
    /** Secret names the project uses that this master does not have: add them before runs need them. */
    missing_secrets: z.array(z.string()),
    /** The same with where each is used (task VM-1519). */
    missing_secret_uses: z.array(ProjectArchiveSecret).optional(),
    /** Global MCP servers and skills the config names that this master does not have. */
    missing_refs: z.object({
      mcp_servers: z.array(z.string()),
      skills: z.array(z.string()),
      /** The source's external git provider (integration) when this master has none of that name (task VM-1519). */
      git_providers: z.array(z.string()).optional(),
    }),
    /** What was adapted (in-progress tasks reset, dropped credentials, …). */
    notes: z.array(z.string()),
    /** The parts the archive holds (VM-1487). */
    parts: z.array(ProjectArchivePart).optional(),
    /**
     * Import into an existing project (VM-1487): config keys it changes (`modes.dev.effort: "low" → "high"`), and per
     * entity the archived rows it keeps out because the project has them (same name, key or title).
     */
    changes: z
      .object({
        config: z.array(z.string()),
        definition_of_done: z.boolean(),
        skipped: z.record(z.string(), z.int().nonnegative()),
      })
      .optional(),
  }),
);
export type ProjectImportResult = z.infer<typeof ProjectImportResult>;

/** Per-entity counts helper shared by export and import. */
export type ProjectArchiveCounts = Partial<Record<ProjectArchiveEntity, number>>;
export type ProjectArchiveRow = JsonObject;
