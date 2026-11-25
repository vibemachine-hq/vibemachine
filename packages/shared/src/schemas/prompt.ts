import { z } from 'zod';
import { BodyText, NonEmptyString, QueryFlag, Timestamp, Ulid, Version } from './common.js';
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
export const HARNESS_PROMPTS = ['dev', 'test', 'merge', 'controller'] as const;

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

/** `GET /projects/:id/prompts`, `GET /prompts` — by name. */
export const PromptListQuery = listQuery({ name: 'string', agent_editable: 'boolean', updated_at: 'time' });
export type PromptListQuery = z.input<typeof PromptListQuery>;
