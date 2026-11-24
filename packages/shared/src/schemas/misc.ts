/** Remaining SPEC §4.11 entities: secrets, push subscriptions, schedules, MCP catalog, global config. */
import { z } from 'zod';
import { JsonObject, NonEmptyString, Timestamp, Ulid, WorkMode } from './common.js';
import { named } from './registry.js';
import { ConfigOverridesSchema, type ConfigOverrides } from '../config/schema.js';

/** Global config document: an override layer on top of the SPEC §5 defaults (config module). */
export const GlobalConfig = named('GlobalConfig', ConfigOverridesSchema, 'Global configuration layer (SPEC §5)');
export type GlobalConfig = ConfigOverrides;

/** Secret metadata; values are write-only and never returned. */
export const Secret = named(
  'Secret',
  z.object({
    name: NonEmptyString,
    /** Project ids allowed to use the secret; empty = none (global use only by privileged jobs). */
    project_ids: z.array(Ulid),
    created_at: Timestamp,
    updated_at: Timestamp,
  }),
);
export type Secret = z.infer<typeof Secret>;

export const SecretPut = named(
  'SecretPut',
  z.object({
    name: NonEmptyString,
    value: z.string(),
    project_ids: z.array(Ulid).optional(),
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
    transport: McpTransport,
    command: z.string().nullable(),
    args: z.array(z.string()),
    url: z.string().nullable(),
    /** Name of the secret it needs, if any. */
    needs_secret: z.string().nullable(),
    default_modes: z.array(WorkMode),
  }),
  'MCP catalog entry (SPEC §13)',
);
export type McpServer = z.infer<typeof McpServer>;
