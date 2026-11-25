/** Remaining SPEC §4.11 entities: secrets, push subscriptions, schedules, MCP catalog, global config. */
import { z } from 'zod';
import { JsonObject, NonEmptyString, Provider, Timestamp, Ulid, WorkMode, Version } from './common.js';
import { named } from './registry.js';
import { ConfigOverridesSchema, type ConfigOverrides } from '../config/schema.js';

/** Global config document: an override layer on top of the SPEC §5 defaults (config module). */
export const GlobalConfig = named('GlobalConfig', ConfigOverridesSchema, 'Global configuration layer (SPEC §5)');
export type GlobalConfig = ConfigOverrides;

/**
 * Secret names double as the environment variable a run receives (SPEC §8), so they must be valid env var names.
 */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const SecretName = named(
  'SecretName',
  z.string().regex(SECRET_NAME_PATTERN),
  'Secret name (= environment variable name in runs)',
);
/** Maximum secret value length (bytes of UTF-8 are not counted separately; 64 KiB of characters). */
export const SECRET_VALUE_MAX = 65_536;

/** Secret metadata; values are write-only and never returned. */
export const Secret = named(
  'Secret',
  z.object({
    name: SecretName,
    version: Version,
    /** Project ids allowed to use the secret; empty = none (global use only by privileged jobs). */
    project_ids: z.array(Ulid),
    created_at: Timestamp,
    updated_at: Timestamp,
  }),
);
export type Secret = z.infer<typeof Secret>;

/** `POST /secrets` — creates or replaces a secret (the value is write-only). */
export const SecretPut = named(
  'SecretPut',
  z.object({
    name: SecretName,
    value: z.string().min(1).max(SECRET_VALUE_MAX),
    /** Project ULIDs or slugs allowed to use it (stored as ULIDs). Kept on replace when omitted. */
    project_ids: z.array(NonEmptyString).optional(),
  }),
);
export type SecretPut = z.input<typeof SecretPut>;

export const PushSubscription = named(
  'PushSubscription',
  z.object({
    id: Ulid,
    endpoint: z.url(),
    keys: z.object({ p256dh: z.string(), auth: z.string() }),
    created_at: Timestamp,
  }),
);
export type PushSubscription = z.infer<typeof PushSubscription>;

export const Schedule = named(
  'Schedule',
  z.object({
    id: Ulid,
    version: Version,
    /** null = global schedule. */
    project_id: Ulid.nullable(),
    name: NonEmptyString,
    /** Cron expression (5 fields). */
    cron: z.string(),
    /** What to do when it fires (e.g. a task template). */
    action: JsonObject,
    enabled: z.boolean(),
    last_run_at: Timestamp.nullable(),
    next_run_at: Timestamp.nullable(),
  }),
  'Cron-like recurring job (SPEC §15)',
);
export type Schedule = z.infer<typeof Schedule>;

export const MCP_TRANSPORTS = ['stdio', 'http', 'sse'] as const;
export const McpTransport = named('McpTransport', z.enum(MCP_TRANSPORTS));
export type McpTransport = z.infer<typeof McpTransport>;

export const McpServer = named(
  'McpServer',
  z.object({
    name: NonEmptyString,
    version: Version,
    transport: McpTransport,
    command: z.string().nullable(),
    args: z.array(z.string()),
    url: z.string().nullable(),
    /** Name of the secret it needs, if any. */
    needs_secret: z.string().nullable(),
    default_modes: z.array(WorkMode),
    description: z.string(),
    /** Providers it is rendered for. */
    providers: z.array(Provider),
    /** Env of the server process: literals or `${VAR}` references to the run env (never secret values). */
    env: z.record(z.string(), z.string()),
    /** Preinstalled in `vibemachine-run`, seeded by the master. */
    builtin: z.boolean(),
  }),
  'MCP catalog entry (SPEC §13)',
);
export type McpServer = z.infer<typeof McpServer>;

/** `GET /projects/:id/mcp?mode=&provider=` — the MCP servers a run of the project gets (task 40). */
export const ProjectMcpQuery = named('ProjectMcpQuery', z.object({ mode: WorkMode, provider: Provider.optional() }));
export type ProjectMcpQuery = z.input<typeof ProjectMcpQuery>;

export const ProjectMcp = named(
  'ProjectMcp',
  z.object({
    project_id: Ulid,
    mode: WorkMode,
    provider: Provider.nullable(),
    /** Catalog entries enabled for the mode (config `mcp.<mode>`), in config order. */
    servers: z.array(McpServer),
    /** Enabled names missing from the catalog. */
    missing: z.array(z.string()),
    /** Enabled entries not rendered for the provider. */
    not_for_provider: z.array(z.string()),
  }),
);
export type ProjectMcp = z.infer<typeof ProjectMcp>;
