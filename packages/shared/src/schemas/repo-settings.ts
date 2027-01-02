import { z } from 'zod';
import { LINE_CONTROL_CHARS } from './common.js';
import { named } from './registry.js';

/**
 * Settings of a repository at its git host (VM-3118), one provider-neutral model: each git adapter maps the ones its
 * host has and names the others as unsupported. Nothing here is stored by VibeMachine; the host is the truth.
 */
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !LINE_CONTROL_CHARS.test(s), { message: 'Must not contain control characters' });

export const REPO_HOST_VISIBILITIES = ['private', 'internal', 'public'] as const;

/** The settings to change; one that is not named is left alone. */
export const RepoSettings = named(
  'RepoSettings',
  z
    .strictObject({
      description: text(350),
      /** Web page of the project; empty = none. */
      homepage: text(255).refine((s) => s === '' || /^https?:\/\/[^\s]+$/i.test(s), {
        message: 'expected an http(s) URL',
      }),
      /** Replaces the list; order and duplicates do not matter. */
      topics: z
        .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}$/, 'expected lowercase letters, digits and "-" (at most 50)'))
        .max(20)
        .transform((t) => [...new Set(t)].sort()),
      /** `internal` = everyone signed in at the host, or of the enterprise; few hosts have it. */
      visibility: z.enum(REPO_HOST_VISIBILITIES),
      issues: z.boolean(),
      wiki: z.boolean(),
      discussions: z.boolean(),
      /** Ways a pull request may be merged at the host. */
      merge_commit: z.boolean(),
      squash_merge: z.boolean(),
      rebase_merge: z.boolean(),
      /** The host deletes a pull request's branch after its merge. */
      delete_branch_on_merge: z.boolean(),
    })
    .partial(),
);
export type RepoSettings = z.infer<typeof RepoSettings>;

export const REPO_SETTING_KEYS = [
  'description',
  'homepage',
  'topics',
  'visibility',
  'issues',
  'wiki',
  'discussions',
  'merge_commit',
  'squash_merge',
  'rebase_merge',
  'delete_branch_on_merge',
] as const satisfies readonly (keyof RepoSettings)[];
export const RepoSettingKey = named('RepoSettingKey', z.enum(REPO_SETTING_KEYS));
export type RepoSettingKey = z.infer<typeof RepoSettingKey>;

export const RepoSettingValue = z.union([z.string(), z.boolean(), z.array(z.string())]);
export type RepoSettingValue = z.infer<typeof RepoSettingValue>;

/** One setting as the host has it. */
export const RepoSettingState = named(
  'RepoSettingState',
  z.object({
    setting: RepoSettingKey,
    /** `unsupported` = the host has no such setting; `unreadable` = it has, but does not show it to this credential. */
    state: z.enum(['ok', 'unsupported', 'unreadable']),
    /** Null unless `ok`. */
    value: RepoSettingValue.nullable(),
    /** Why it is unsupported or unreadable. */
    reason: z.string().nullable(),
  }),
);
export type RepoSettingState = z.infer<typeof RepoSettingState>;

/** `GET /projects/:id/repos/:repo/settings`: every setting of the model, in its order. */
export const RepoSettingsView = named(
  'RepoSettingsView',
  z.object({
    repo: z.string(),
    /** Kind of the git host (`github`, `gitea`, …). */
    provider: z.string(),
    /** The repo's name at the host, below the integration's owner. */
    remote_name: z.string(),
    settings: z.array(RepoSettingState),
  }),
);
export type RepoSettingsView = z.infer<typeof RepoSettingsView>;

export const RepoSettingsChange = named(
  'RepoSettingsChange',
  z.strictObject({
    settings: RepoSettings.refine((s) => Object.values(s).some((v) => v !== undefined), {
      message: 'name at least one setting',
    }),
    /** Only compare: nothing is sent to the host. */
    dry_run: z.boolean().default(false),
  }),
);
export type RepoSettingsChange = z.input<typeof RepoSettingsChange>;

/**
 * What became of one setting: `unchanged` (the host has the value already), `would_change` (dry run), `applied`,
 * `refused` (the host said no: plan, permission, rule), `failed` (no clear answer, it may or may not be changed, or not
 * tried because the host stopped answering) or `unsupported`.
 */
export const REPO_SETTING_OUTCOMES = [
  'unchanged',
  'would_change',
  'applied',
  'refused',
  'failed',
  'unsupported',
] as const;

export const RepoSettingsResult = named(
  'RepoSettingsResult',
  z.object({
    repo: z.string(),
    provider: z.string(),
    remote_name: z.string(),
    dry_run: z.boolean(),
    /** One per named setting. */
    items: z.array(
      z.object({
        setting: RepoSettingKey,
        outcome: z.enum(REPO_SETTING_OUTCOMES),
        /** The host's value before; null when it is not shown. */
        from: RepoSettingValue.nullable(),
        to: RepoSettingValue,
        reason: z.string().nullable(),
      }),
    ),
  }),
);
export type RepoSettingsResult = z.infer<typeof RepoSettingsResult>;
