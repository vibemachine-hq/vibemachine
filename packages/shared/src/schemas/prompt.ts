import { z } from 'zod';
import { BodyText, NonEmptyString, QueryFlag, Timestamp, SCHEDULED_MODES, Ulid, Version } from './common.js';
import { named } from './registry.js';
import { listQuery } from '../api/list.js';

/** SPEC §4.11 `prompts`: versioned, global or per project. */
export const PROMPT_SCOPES = ['global', 'project'] as const;
export const PromptScope = named('PromptScope', z.enum(PROMPT_SCOPES));
export type PromptScope = z.infer<typeof PromptScope>;

export const PromptVersion = named(
  'PromptVersion',
  z.object({
    version: z.int().min(1),
    body: z.string(),
    /** Unified diff against the previous version (empty for version 1). */
    diff: z.string(),
    author: z.string(),
    created_at: Timestamp,
  }),
);
export type PromptVersion = z.infer<typeof PromptVersion>;

export const Prompt = named(
  'Prompt',
  z.object({
    id: Ulid,
    scope: PromptScope,
    /** null for global prompts. */
    project_id: Ulid.nullable(),
    name: NonEmptyString,
    /** Body of the current (or requested) version. */
    body: z.string(),
    /** Current version (If-Match version); with `?version=N` the requested version N. */
    version: Version,
    agent_editable: z.boolean(),
    versions: z.array(PromptVersion).optional(),
    updated_at: Timestamp,
  }),
  'A versioned prompt (SPEC §4.11)',
);
export type Prompt = z.infer<typeof Prompt>;

/** Prompt names: lower-case letters, digits, `.`, `_`, `-` (e.g. `dev`, `merge.md`), at most 64 chars. */
export const PROMPT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PromptName = z.string().regex(PROMPT_NAME_PATTERN, 'lower-case letters, digits, ".", "_" or "-"');

/** Default harness prompts seeded as global prompts on first start (content refined by task 44). */
export const HARNESS_PROMPTS = ['dev', 'test', 'merge', 'research', 'design', 'controller', 'chat'] as const;

export * from './rules.js';

/** `PUT /projects/:id/prompts/:name`, `PUT /prompts/:name` — creates the prompt or appends a version. */
export const PromptPut = named(
  'PromptPut',
  z.object({
    body: BodyText,
    /** Whether runs may edit it (project prompts); owner/controllers only. Kept when omitted, false on create. */
    agent_editable: z.boolean().optional(),
  }),
);
export type PromptPut = z.input<typeof PromptPut>;

/** `GET …/prompts/:name` */
export const PromptGetQuery = z.object({
  /** Body of this version instead of the current one. */
  version: z.coerce.number().int().min(1).optional(),
  /** Include the version history (newest first, with diffs and authors). */
  history: QueryFlag.optional(),
});
export type PromptGetQuery = z.input<typeof PromptGetQuery>;

/** `POST …/prompts/:name/revert` — a new version with the body of `version`. */
export const PromptRevert = named('PromptRevert', z.object({ version: z.int().min(1) }));
export type PromptRevert = z.input<typeof PromptRevert>;

/**
 * `DELETE /projects/:id/prompts/:name` (task VM-151): the removed project prompt with its version history (archived in
 * the `prompt.changed` event too) and the prompt the project now runs with — the global one of that name, or null.
 */
export const PromptDeleted = named(
  'PromptDeleted',
  z.object({
    deleted: Prompt,
    effective: Prompt.nullable(),
  }),
);
export type PromptDeleted = z.infer<typeof PromptDeleted>;

/** `GET /projects/:id/prompts`, `GET /prompts` — by name. */
export const PromptListQuery = listQuery({ name: 'string', agent_editable: 'boolean', updated_at: 'time' });
export type PromptListQuery = z.input<typeof PromptListQuery>;

/** `?mode=` of the harness preview (task 142). */
export const HarnessQuery = named('HarnessQuery', z.object({ mode: z.enum(SCHEDULED_MODES).default('dev') }));
export type HarnessQuery = z.infer<typeof HarnessQuery>;

/**
 * `POST …/harness/preview` (task 143): the harness as it would be with a draft `prompt_builder` for the layer being
 * edited (the project's, or the global one) — the draft replaces that layer's `prompt_builder` overrides.
 */
export const HarnessDraft = named(
  'HarnessDraft',
  z.object({
    mode: z.enum(SCHEDULED_MODES),
    prompt_builder: z.record(z.string(), z.unknown()).nullable(),
  }),
);
export type HarnessDraft = z.infer<typeof HarnessDraft>;

/**
 * `GET /projects/:id/harness`, `GET /harness` (SPEC §6.3.1, task 142): the harness a run of the mode gets, from the
 * prompt builder options and additional instructions, with each block's token estimate and the config options (and
 * their layer) that shaped it. `base` is set when an owner-edited mode prompt replaces the built-in blocks.
 */
export const PromptPreview = named(
  'PromptPreview',
  z.object({
    mode: z.enum(SCHEDULED_MODES),
    project_id: Ulid.nullable(),
    text: z.string(),
    tokens: z.int().min(0),
    base: z.object({ scope: PromptScope, version: z.int().min(1) }).nullable(),
    blocks: z.array(
      z.object({
        id: z.string(),
        tokens: z.int().min(0),
        /** The block's text (the harness is the blocks joined; task 143 highlights them). */
        text: z.string(),
        sources: z.array(
          z.object({ path: z.string(), source: z.enum(['default', 'global', 'project', 'mode', 'task']) }),
        ),
        /** A rules block (VM-1735): the rules prompt it shows, its layer and version. */
        rule: z.object({ name: z.string(), scope: PromptScope, version: z.int().min(1) }).optional(),
      }),
    ),
    /**
     * Context providers added after the harness and their token budgets (task 164, SPEC §17.17): `dynamic` (task,
     * answers, memory, summary) is assembled by the master; `repo_map` and `code_search` by the node after checkout.
     * The tokens they used per run are in the run's `run.context` events.
     */
    context: z
      .array(
        z.object({
          name: z.enum(['dynamic', 'repo_map', 'code_search']),
          budget_tokens: z.int().min(0),
          where: z.enum(['master', 'node']),
          path: z.string(),
          source: z.enum(['default', 'global', 'project', 'mode', 'task']),
        }),
      )
      .optional(),
    /**
     * The generated "Your permissions" section a run of this mode gets right after the harness (VM-902, task VM-922):
     * the role's effective permissions of the previewed layer (global; project = global + project), live — a run fixes
     * them at its start. Not part of `text`/`tokens`, which stay the harness alone.
     */
    permissions: z
      .object({
        role: z.string(),
        text: z.string(),
        tokens: z.int().min(0),
      })
      .optional(),
    /**
     * The mode's run length and the timings derived from it (VM-1601): no new task with fewer than
     * `min_minutes_for_new_task` minutes left (`min(30, ⌊max_run_minutes / 4⌋)`), the time-left warning
     * `warn_before_minutes` before the limit (`min(15, ⌊max_run_minutes / 4⌋)`); 0 = none.
     */
    timings: z
      .object({
        max_run_minutes: z.int(),
        min_minutes_for_new_task: z.int().min(0),
        warn_before_minutes: z.int().min(0),
      })
      .optional(),
  }),
);
export type PromptPreview = z.infer<typeof PromptPreview>;
