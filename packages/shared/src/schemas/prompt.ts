import { z } from 'zod';
import { NonEmptyString, Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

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
    version: z.int().min(1),
    agent_editable: z.boolean(),
    versions: z.array(PromptVersion).optional(),
    updated_at: Timestamp,
  }),
  'A versioned prompt (SPEC §4.11)',
);
export type Prompt = z.infer<typeof Prompt>;

/** `PUT /projects/:id/prompts/:name`, `PUT /prompts/:name` */
export const PromptPut = named('PromptPut', z.object({ body: z.string() }));
export type PromptPut = z.input<typeof PromptPut>;

/** `POST /projects/:id/prompts/:name/revert` */
export const PromptRevert = named('PromptRevert', z.object({ version: z.int().min(1) }));
export type PromptRevert = z.input<typeof PromptRevert>;
