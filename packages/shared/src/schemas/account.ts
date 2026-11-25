import { z } from 'zod';
import { NonEmptyString, Provider, Timestamp, Ulid, Version } from './common.js';
import { SecretName } from './misc.js';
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
    /**
     * Vault secret with the account's credential (task 41): a Claude `setup-token` (subscription, delivered as
     * `CLAUDE_CODE_OAUTH_TOKEN`) or an API key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`). Null = node-local login in
     * `<node data>/accounts/<id>/` (Codex device login, Claude OAuth fallback; SPEC §17.30.1).
     */
    secret: SecretName.nullable(),
    /** Why the account is `invalid`/`exhausted` (last provider error), null otherwise. */
    state_reason: z.string().nullable(),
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
    /** Project ULIDs or slugs (stored as ULIDs); empty = all. */
    allowed_projects: z.array(NonEmptyString).optional(),
    secret: SecretName.optional(),
  }),
);
export type AccountCreate = z.input<typeof AccountCreate>;

export const AccountPatch = named(
  'AccountPatch',
  z
    .object({
      name: NonEmptyString,
      priority: z.int(),
      allowed_projects: z.array(NonEmptyString),
      secret: SecretName.nullable(),
      /** Only back to `ok` (after a re-login or a mistaken limit); clears `limited_until` and `state_reason`. */
      state: z.literal('ok'),
    })
    .partial(),
);
export type AccountPatch = z.input<typeof AccountPatch>;
