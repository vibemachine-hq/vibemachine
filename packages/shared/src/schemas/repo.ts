import { z } from 'zod';
import { NonEmptyString, Ulid, Version } from './common.js';
import { named } from './registry.js';

/** SPEC §4.2 */
export const REPO_ROLES = ['workspace', 'code', 'reference'] as const;
export const RepoRole = named('RepoRole', z.enum(REPO_ROLES));
export type RepoRole = z.infer<typeof RepoRole>;

export const DEFAULT_AGENT_BRANCH_PATTERN = 'vibem/run-{run}';

export const Repo = named(
  'Repo',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    name: NonEmptyString,
    role: RepoRole,
    /** Git provider ref or URL. */
    remote: z.string(),
    /** Relative mount path in the workspace; the workspace repo is ".". */
    path: z.string(),
    default_branch: z.string(),
    readonly: z.boolean(),
    /** Remote names agents may push to. */
    push_allow: z.array(z.string()),
    push_deny: z.array(z.string()),
    agent_branch_pattern: z.string(),
    /** Branch run branches are merged into (defaults to `default_branch`). */
    merge_to: z.string(),
  }),
  'A git repository of a project (SPEC §4.2)',
);
export type Repo = z.infer<typeof Repo>;

export const RepoCreate = named(
  'RepoCreate',
  z.object({
    name: NonEmptyString,
    role: RepoRole.default('code'),
    remote: z.string().optional(),
    path: z.string().optional(),
    default_branch: z.string().optional(),
    readonly: z.boolean().optional(),
    push_allow: z.array(z.string()).optional(),
    push_deny: z.array(z.string()).optional(),
    agent_branch_pattern: z.string().optional(),
    merge_to: z.string().optional(),
  }),
);
export type RepoCreate = z.input<typeof RepoCreate>;

export const RepoPatch = named(
  'RepoPatch',
  z
    .object({
      name: NonEmptyString,
      remote: z.string(),
      path: z.string(),
      default_branch: z.string(),
      readonly: z.boolean(),
      push_allow: z.array(z.string()),
      push_deny: z.array(z.string()),
      agent_branch_pattern: z.string(),
      merge_to: z.string(),
    })
    .partial(),
);
export type RepoPatch = z.input<typeof RepoPatch>;
