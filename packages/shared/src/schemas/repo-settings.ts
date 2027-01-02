import { z } from 'zod';
import { BODY_CONTROL_CHARS, LINE_CONTROL_CHARS } from './common.js';
import { SecretRefName } from './misc.js';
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

/** Name of a CI variable or secret; hosts store them in upper case. */
const CiName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/, 'expected upper-case letters, digits and "_"');
const entries = <T extends z.ZodType>(value: T) =>
  z
    .record(CiName, value)
    .refine((r) => Object.keys(r).length > 0, { message: 'name at least one' })
    .refine((r) => Object.keys(r).length <= 100, { message: 'at most 100 at once' });

/** One rule as the host names it; the host checks its parameters. */
const RepoRule = z.strictObject({
  type: text(100).min(1),
  parameters: z.record(z.string(), z.unknown()).optional(),
});
const rulesetFields = {
  name: text(100).min(1),
  target: z.enum(['branch', 'tag', 'push']),
  /** `evaluate` = only report; few plans have it. */
  enforcement: z.enum(['active', 'evaluate', 'disabled']),
  /** Who may pass the rules by. Left out: as it is at the host. */
  bypass_actors: z
    .array(
      z.strictObject({
        actor_id: z.number().int().nullable().optional(),
        actor_type: text(100),
        bypass_mode: text(100).optional(),
      }),
    )
    .max(100)
    .optional(),
  /** Which refs it applies to (`ref_name: {include, exclude}`). Left out: as it is at the host. */
  conditions: z.record(z.string(), z.unknown()).nullable().optional(),
  /** The whole list; a parameter that is left out of a rule stays as it is at the host. */
  rules: z.array(RepoRule).max(100),
};

/** Rules for branches or tags of a repo, under a name. */
export const RepoRulesetSpec = named('RepoRulesetSpec', z.strictObject(rulesetFields));
export type RepoRulesetSpec = z.infer<typeof RepoRulesetSpec>;

const unused = z.unknown().optional();
/** {@link RepoRulesetSpec}, or a ruleset as GitHub exports it or its API answers it: what belongs to the source is not used. */
export const RepoRulesetInput = named(
  'RepoRulesetInput',
  z.strictObject({
    ...rulesetFields,
    id: unused,
    node_id: unused,
    source: unused,
    source_type: unused,
    created_at: unused,
    updated_at: unused,
    current_user_can_bypass: unused,
    _links: unused,
  }),
);
export type RepoRulesetInput = z.infer<typeof RepoRulesetInput>;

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
        .max(20),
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
      /** CI of the host (GitHub Actions) runs in this repo. */
      ci_enabled: z.boolean(),
      /** Actions a workflow may use: any, those of the repo's owner, or the ones the next three settings name. */
      ci_allowed_actions: z.enum(['all', 'local_only', 'selected']),
      /** With `selected`: actions made by the host itself. */
      ci_allow_host_actions: z.boolean(),
      /** With `selected`: actions of creators the host verified. */
      ci_allow_verified_actions: z.boolean(),
      /** With `selected`: `owner/name@ref`, `*` allowed. Replaces the list. */
      ci_allowed_patterns: z.array(text(300).min(1)).max(200),
      /** What the token a CI job gets may do by default. */
      ci_token_permissions: z.enum(['read', 'write']),
      ci_may_approve_pull_requests: z.boolean(),
      /** CI variables by name; null removes one. The ones not named stay. */
      variables: entries(
        z
          .string()
          .max(48 * 1024)
          .refine((s) => !BODY_CONTROL_CHARS.test(s), { message: 'Must not contain control characters' })
          .nullable(),
      ),
      /** CI secrets by name, each filled from a secret of the vault; null removes one. The ones not named stay. */
      secrets: entries(z.strictObject({ secret: SecretRefName }).nullable()),
      /** Created, or updated when the repo has one of that name. The ones not named stay. */
      rulesets: z
        .array(RepoRulesetInput)
        .min(1)
        .max(50)
        .refine((l) => new Set(l.map((r) => r.name)).size === l.length, { message: 'a name is used twice' }),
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
  'ci_enabled',
  'ci_allowed_actions',
  'ci_allow_host_actions',
  'ci_allow_verified_actions',
  'ci_allowed_patterns',
  'ci_token_permissions',
  'ci_may_approve_pull_requests',
  'variables',
  'secrets',
  'rulesets',
] as const satisfies readonly (keyof RepoSettings)[];
export const RepoSettingKey = named('RepoSettingKey', z.enum(REPO_SETTING_KEYS));
export type RepoSettingKey = z.infer<typeof RepoSettingKey>;

/** The settings that hold entries by name; each entry has an outcome of its own. */
export const REPO_SETTING_COLLECTIONS = [
  'variables',
  'secrets',
  'rulesets',
] as const satisfies readonly RepoSettingKey[];
export type RepoSettingCollection = (typeof REPO_SETTING_COLLECTIONS)[number];

/**
 * `variables` are a record, `secrets` the names only (no host shows a value), `rulesets` a list of
 * {@link RepoRulesetSpec}.
 */
export const RepoSettingValue = z.union([
  z.string(),
  z.boolean(),
  z.array(z.string()),
  z.record(z.string(), z.string()),
  RepoRulesetSpec,
  z.array(RepoRulesetSpec),
]);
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
    /** One per named setting; of variables, secrets and rulesets one per named entry. */
    items: z.array(
      z.object({
        setting: RepoSettingKey,
        /** The variable, secret or ruleset; null for the other settings. */
        name: z.string().nullable(),
        outcome: z.enum(REPO_SETTING_OUTCOMES),
        /**
         * The host's value before; null when there is none or it is not shown. A secret is only ever `set` or `not set`.
         */
        from: RepoSettingValue.nullable(),
        /** Null = removed. A secret: `set`, `replaced` or `not set`. */
        to: RepoSettingValue.nullable(),
        reason: z.string().nullable(),
      }),
    ),
  }),
);
export type RepoSettingsResult = z.infer<typeof RepoSettingsResult>;
