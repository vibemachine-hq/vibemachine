import { z } from 'zod';
import { AutomationAction, AutomationWhen } from './automation.js';
import { BodyText, NameText, Timestamp, TitleText, Ulid } from './common.js';
import { DeployAction, EnvironmentName, EnvironmentVars, HealthCheck } from './environment.js';
import { MILESTONE_KEY_PATTERN } from './milestone.js';
import { named } from './registry.js';

/**
 * Config as code (SPEC §17.25, task VM-24): `.vibemachine/project.yaml` in the workspace repo mirrors the project's
 * config overrides (prompt-builder options, MCP/skills selection and every other project setting except
 * `config_sync` itself), its automations and environments and, with `config_sync.milestones`, its milestones. The DB
 * stays the source of truth: the master validates edits from git and applies them as new versions, and commits DB
 * changes to the file. Secrets are never in it: only secret names and `{{secret:NAME}}` references.
 */
export const CONFIG_SYNC_PATH = '.vibemachine/project.yaml';
export const CONFIG_SYNC_FORMAT_VERSION = 1;

/** An automation in the file (matched by name; a webhook's `secret` is a secret name). */
export const ProjectYamlAutomation = z
  .object({
    name: NameText,
    enabled: z.boolean().default(true),
    when: AutomationWhen,
    then: AutomationAction,
    max_per_hour: z.int().min(1).max(1000).default(20),
  })
  .strict();
export type ProjectYamlAutomation = z.infer<typeof ProjectYamlAutomation>;

/** An environment in the file (matched by name). */
export const ProjectYamlEnvironment = z
  .object({
    name: EnvironmentName,
    url: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .nullable()
      .default(null),
    gate: z.enum(['none', 'approval']).default('none'),
    deploy: DeployAction,
    health: HealthCheck.nullable().default(null),
    vars: EnvironmentVars.default({}),
    runs_may_deploy: z.boolean().nullable().default(null),
  })
  .strict();
export type ProjectYamlEnvironment = z.infer<typeof ProjectYamlEnvironment>;

/** A milestone in the file (matched by key; removing one from the file does not delete it). */
export const ProjectYamlMilestone = z
  .object({
    key: z.string().regex(MILESTONE_KEY_PATTERN),
    title: TitleText,
    acceptance: z.array(BodyText).default([]),
    order: z.int().optional(),
  })
  .strict();
export type ProjectYamlMilestone = z.infer<typeof ProjectYamlMilestone>;

/** The whole file. Omitted sections are empty (an omitted `milestones` leaves milestones alone). */
export const ProjectYaml = z
  .object({
    version: z.literal(CONFIG_SYNC_FORMAT_VERSION).default(CONFIG_SYNC_FORMAT_VERSION),
    config: z.record(z.string(), z.unknown()).default({}),
    automations: z.array(ProjectYamlAutomation).max(200).default([]),
    environments: z.array(ProjectYamlEnvironment).max(50).default([]),
    milestones: z.array(ProjectYamlMilestone).max(500).optional(),
  })
  .strict();
export type ProjectYaml = z.infer<typeof ProjectYaml>;

export const CONFIG_SYNC_STATUSES = ['off', 'ok', 'conflict', 'approval', 'invalid', 'error'] as const;

/** `GET /projects/:id/config-sync`, `POST /projects/:id/config-sync`. */
export const ConfigSyncStatus = named(
  'ConfigSyncStatus',
  z.object({
    project_id: Ulid,
    enabled: z.boolean(),
    /** Path of the file in the workspace repo. */
    path: z.string(),
    /** Workspace repo and branch the file lives on; null when the project has none on its git provider. */
    repo: z.string().nullable(),
    branch: z.string().nullable(),
    /**
     * `off` (`config_sync.enabled` false) · `ok` · `conflict` (both sides changed; inbox item) · `approval` (a git
     * edit touches owner-only parts; inbox item) · `invalid` (the file was refused; inbox item) · `error`.
     */
    status: z.enum(CONFIG_SYNC_STATUSES),
    error: z.string().nullable(),
    /** The open inbox item about the file, or null. */
    item_id: Ulid.nullable(),
    /** Blob sha of the file as last read or written. */
    git_sha: z.string().nullable(),
    synced_at: Timestamp.nullable(),
    /** What the last sync did (POST only): `none`, `applied` (git → DB), `committed` (DB → git), `waiting`. */
    action: z.enum(['none', 'applied', 'committed', 'waiting']).optional(),
  }),
);
export type ConfigSyncStatus = z.infer<typeof ConfigSyncStatus>;
