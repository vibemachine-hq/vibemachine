import { z } from 'zod';
import { NonEmptyString, Provider, Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';

/** SPEC §4.9 */
export const ACCOUNT_KINDS = ['subscription', 'api_key'] as const;
export const AccountKind = named('AccountKind', z.enum(ACCOUNT_KINDS));
export type AccountKind = z.infer<typeof AccountKind>;

export const ACCOUNT_STATES = ['ok', 'limited', 'exhausted', 'invalid'] as const;
export const AccountState = named('AccountState', z.enum(ACCOUNT_STATES));
export type AccountState = z.infer<typeof AccountState>;

export const UsageWindow = named(
  'UsageWindow',
  z.object({
    window_start: Timestamp.nullable(),
    input: z.int().min(0),
    output: z.int().min(0),
    cache_read: z.int().min(0),
    cache_write: z.int().min(0),
    cost_usd: z.number().min(0),
    runs: z.int().min(0),
  }),
  'Usage counters over a window, computed from run usage',
);
export type UsageWindow = z.infer<typeof UsageWindow>;

export const Account = named(
  'Account',
  z.object({
    id: Ulid,
    version: Version,
    provider: Provider,
    name: NonEmptyString,
    kind: AccountKind,
    /** Node ids where the account is logged in. */
    nodes: z.array(Ulid),
    priority: z.int(),
    state: AccountState,
    limited_until: Timestamp.nullable(),
    usage_windows: z.object({ five_hour: UsageWindow, weekly: UsageWindow }),
    /** Empty = all projects. */
    allowed_projects: z.array(Ulid),
  }),
  'A Claude or Codex login (SPEC §4.9)',
);
export type Account = z.infer<typeof Account>;

export const AccountCreate = named(
  'AccountCreate',
  z.object({
    provider: Provider,
    name: NonEmptyString,
    kind: AccountKind,
    priority: z.int().optional(),
    allowed_projects: z.array(Ulid).optional(),
  }),
);
export type AccountCreate = z.input<typeof AccountCreate>;

export const AccountPatch = named(
  'AccountPatch',
  z
    .object({
      name: NonEmptyString,
      priority: z.int(),
      allowed_projects: z.array(Ulid),
    })
    .partial(),
);
export type AccountPatch = z.input<typeof AccountPatch>;
