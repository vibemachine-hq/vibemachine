import { z } from 'zod';
import { JsonObject, KeyPrefix, NonEmptyString, Slug, Timestamp, Ulid, BodyText, NameText, Version } from './common.js';
import { named } from './registry.js';
import { RepoCreate } from './repo.js';

/** SPEC §4.1 */
export const PROJECT_STATUSES = ['active', 'paused', 'archived', 'done'] as const;
export const ProjectStatus = named('ProjectStatus', z.enum(PROJECT_STATUSES));
export type ProjectStatus = z.infer<typeof ProjectStatus>;

/** SPEC §17.34: `product` = backlog + autonomous loop; `workshop` = chat-first ad-hoc work, no loop (task 328). */
export const PROJECT_KINDS = ['product', 'workshop'] as const;
export const ProjectKind = named('ProjectKind', z.enum(PROJECT_KINDS));
export type ProjectKind = z.infer<typeof ProjectKind>;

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
    repos: z.array(RepoCreate).optional(),
    template: z.string().optional(),
    /** Explicit task key prefix; derived from the slug when omitted (SPEC §4.1). */
    key_prefix: KeyPrefix.optional(),
    /** Git provider name (owner only; default: the default provider, decision 59). */
    git_provider: z.string().min(1).max(40).optional(),
    /** Default `product`; `workshop` = chat-first project without the autonomous loop (SPEC §17.34, task 328). */
    kind: ProjectKind.optional(),
  }),
);
export type ProjectCreate = z.input<typeof ProjectCreate>;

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
        error:
          'a project keeps the git provider it was created with (moving projects between providers is not supported)',
      }),
    })
    .partial(),
);
export type ProjectPatch = z.input<typeof ProjectPatch>;

/** Status actions: `POST /projects/:id/<action>`. */
export const PROJECT_ACTIONS = ['pause', 'resume', 'archive', 'done'] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];
