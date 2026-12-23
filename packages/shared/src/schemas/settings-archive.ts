import { z } from 'zod';
import { Timestamp } from './common.js';
import { named } from './registry.js';

/**
 * Master settings export / import (task VM-1543, SPEC §17.16.1): what a new install needs besides the projects and
 * the vault — the global config layer, integrations (git providers, AI accounts, notification channels, MCP, …),
 * global prompts, skills, MCP servers, automations, schedules and pipelines, and the nodes' settings. Rows are the
 * master's rows (integrations: their API view); secret values never, only names. Order on a fresh master: projects →
 * secrets → settings.
 */
import {
  SETTINGS_ARCHIVE_FORMAT,
  SETTINGS_ARCHIVE_MAX_BYTES,
  SETTINGS_ARCHIVE_VERSION,
  SETTINGS_CONFIG_REFUSED,
} from './archive-parts.js';
export { SETTINGS_ARCHIVE_FORMAT, SETTINGS_ARCHIVE_MAX_BYTES, SETTINGS_ARCHIVE_VERSION, SETTINGS_CONFIG_REFUSED };

/** Entity arrays of a settings archive, in import order. */
export const SETTINGS_ARCHIVE_ENTITIES = [
  'integrations',
  'prompts',
  'skills',
  'mcp_servers',
  'automations',
  'schedules',
  'pipelines',
  'nodes',
] as const;
export type SettingsArchiveEntity = (typeof SETTINGS_ARCHIVE_ENTITIES)[number];

const Row = z.record(z.string(), z.unknown());
const Rows = z.array(Row);

export const SettingsArchive = named(
  'SettingsArchive',
  z.object({
    format: z.literal(SETTINGS_ARCHIVE_FORMAT),
    format_version: z.literal(SETTINGS_ARCHIVE_VERSION),
    exported_at: Timestamp,
    source: z.object({ version: z.string(), migration: z.string().nullable() }),
    /** The global config layer, danger switches left out (they go on only with the password). */
    config: Row,
    entities: z.object(
      Object.fromEntries(SETTINGS_ARCHIVE_ENTITIES.map((e) => [e, Rows.default([])])) as {
        [K in SettingsArchiveEntity]: z.ZodDefault<typeof Rows>;
      },
    ),
    /** Vault secret names the settings use (values never). */
    secrets: z.array(z.object({ name: z.string(), where: z.array(z.string()) })),
    counts: z.record(z.string(), z.int().nonnegative()),
  }),
  'A master settings export (SPEC §17.16.1)',
);
export type SettingsArchive = z.infer<typeof SettingsArchive>;

/** `POST /settings/import` */
export const SettingsImport = named(
  'SettingsImport',
  z.object({
    archive: SettingsArchive,
    /** Only report what would change. */
    dry_run: z.boolean().optional(),
  }),
);
export type SettingsImport = z.input<typeof SettingsImport>;

/** What happened to one archived row. */
export const SettingsImportItem = named(
  'SettingsImportItem',
  z.object({
    entity: z.string(),
    name: z.string(),
    /**
     * `created`; `updated` (a global prompt's new version, a node's settings); `unchanged`; `exists` (a row of that
     * name is here: kept as it is); `skipped` (`reason` says why: a missing secret, a node not joined yet, …).
     */
    action: z.enum(['created', 'updated', 'unchanged', 'exists', 'skipped']),
    reason: z.string().optional(),
    /** Created disabled (`reason` says why). */
    disabled: z.boolean().optional(),
  }),
);
export type SettingsImportItem = z.infer<typeof SettingsImportItem>;

export const SettingsImportResult = named(
  'SettingsImportResult',
  z.object({
    dry_run: z.boolean(),
    /** Config keys it changes (`limits.max_parallel_runs: 2 → 3`). */
    config: z.array(z.string()),
    items: z.array(SettingsImportItem),
    /** Secret names the settings use that this master does not have: import the secrets file first. */
    missing_secrets: z.array(z.string()),
    notes: z.array(z.string()),
  }),
);
export type SettingsImportResult = z.infer<typeof SettingsImportResult>;
