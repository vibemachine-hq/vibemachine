import { z } from 'zod';
import { NonEmptyString, Provider, Timestamp, Ulid, Version } from './common.js';
import { SECRET_VALUE_MAX, SecretName } from './misc.js';
import { ACCOUNT_PLAN_PATTERN } from '../account-plan.js';
import { LimitedRuns } from './limited-runs.js';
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

/**
 * Account-wide limit windows as the provider reports them (task 528): Claude's stream-json `rate_limit_event`
 * (`unifiedWindows.<name>.utilization` 0–1, `resetsAt`, `status`), Codex's rate limits (used percent of the primary /
 * secondary window). They include use outside VibeMachine (other machines, the owner's own chats), so they are the
 * source of truth for the limit bars; locally counted tokens (`usage_windows`) are only VibeMachine's share.
 */
export const ProviderLimitWindow = named(
  'ProviderLimitWindow',
  z.object({
    /** Provider window name: `five_hour`, `seven_day`, `seven_day_opus`, … (Codex: `primary`, `secondary`). */
    name: z.string(),
    /** Used share 0–1. */
    utilization: z.number().min(0),
    resets_at: Timestamp.nullable(),
    /** Provider status (`allowed`, `allowed_warning`, `rejected`), null when not reported. */
    status: z.string().nullable(),
    /** Window length in minutes when the provider says (Codex), else null. */
    window_minutes: z.int().nullable(),
  }),
);
export type ProviderLimitWindow = z.infer<typeof ProviderLimitWindow>;

export const ProviderLimits = named(
  'ProviderLimits',
  z.object({
    windows: z.array(ProviderLimitWindow),
    /** When the provider last reported them. */
    updated_at: Timestamp,
  }),
);
export type ProviderLimits = z.infer<typeof ProviderLimits>;

/**
 * Provider windows that block the whole account when full (VM-738): Claude's 5 h and weekly windows, Codex's primary
 * and secondary. Model-specific windows (`seven_day_opus`, `seven_day_sonnet`) do not: other models still work.
 */
export const BLOCKING_PROVIDER_WINDOWS: readonly string[] = ['five_hour', 'seven_day', 'primary', 'secondary'];

/**
 * When the provider-reported limits free the account again (VM-738): the latest future reset among the blocking
 * windows that are used up (utilization ≥ 100 % or status `rejected`); null when none is full or the report has no
 * future reset for it (a past reset means the window restarted since the report).
 */
export function providerLimitUntil(limits: ProviderLimits | null | undefined, now: number): string | null {
  let until: string | null = null;
  for (const w of limits?.windows ?? []) {
    if (!BLOCKING_PROVIDER_WINDOWS.includes(w.name)) continue;
    if (w.utilization < 1 && w.status !== 'rejected') continue;
    if (!w.resets_at || Date.parse(w.resets_at) <= now) continue;
    if (until === null || Date.parse(w.resets_at) > Date.parse(until)) until = w.resets_at;
  }
  return until;
}

/** A blocking window at or above this share takes no new run (VM-1655): a run started there ends limited at once. */
export const NEAR_LIMIT_UTILIZATION = 0.98;
/** Window statuses that mean the provider limits the account now (`rejected`: Claude; `limited`: generic). */
const LIMITED_WINDOW_STATUSES: readonly string[] = ['rejected', 'limited'];

/**
 * A blocking provider window that takes no new run (VM-1655): status limited (`rejected`, `limited`) or utilization
 * at or above {@link NEAR_LIMIT_UTILIZATION}, with a future reset (a past one means the window restarted since the
 * report). Null when every blocking window has room. The latest such reset wins.
 */
export function providerNearLimit(
  limits: ProviderLimits | null | undefined,
  now: number,
): { window: string; utilization: number; until: string } | null {
  let found: { window: string; utilization: number; until: string } | null = null;
  for (const w of limits?.windows ?? []) {
    if (!BLOCKING_PROVIDER_WINDOWS.includes(w.name)) continue;
    if (w.utilization < NEAR_LIMIT_UTILIZATION && !LIMITED_WINDOW_STATUSES.includes(w.status ?? '')) continue;
    if (!w.resets_at || Date.parse(w.resets_at) <= now) continue;
    if (!found || Date.parse(w.resets_at) > Date.parse(found.until))
      found = { window: w.name, utilization: w.utilization, until: w.resets_at };
  }
  return found;
}

/**
 * Until when an account is at its usage limit as of `now` (VM-738), null when it is not: the later of a stored
 * `limited` state's future `limited_until` and the provider-reported full window ({@link providerLimitUntil}).
 * Only `ok` and `limited` accounts are judged; other states are unusable anyway.
 */
export function accountLimitedUntil(
  a: { state: string; limited_until: string | null; provider_limits?: ProviderLimits | null },
  now: number,
): string | null {
  if (a.state !== 'ok' && a.state !== 'limited') return null;
  const stored = a.state === 'limited' && a.limited_until && Date.parse(a.limited_until) > now ? a.limited_until : null;
  const provider = providerLimitUntil(a.provider_limits, now);
  if (!stored) return provider;
  if (!provider) return stored;
  return Date.parse(provider) > Date.parse(stored) ? provider : stored;
}

// Usage windows and plans (VM-969, VM-970) live in the zod-free account-plan.ts (the CLI bundle uses them, VM-1095).
export {
  CAPACITY_MIN_UTILIZATION,
  CODEX_PLAN_CAPACITY_RATIO,
  PLAN_CAPACITY_RATIO,
  USAGE_WINDOWS,
  WINDOW_ALIGN_TOLERANCE_MS,
  FORECAST_MIN_ELAPSED_MS,
  currentUsageWindow,
  limitForecast,
  windowUtilization,
  type LimitForecast,
  planLabel,
  planRatio,
  providerWindowOf,
  providerWindowStart,
  shownProviderWindow,
  windowCapacity,
  type UsageWindowKey,
} from '../account-plan.js';

/**
 * State of a node-local login on one node (SPEC §17.30.1, task 215): `invalid` after the provider refused it in a run
 * there (e.g. a used refresh token) — placement skips the pair until a re-login or `vibem account set --state ok
 * --node`. Vault-backed accounts have no per-node state (one credential everywhere: the account itself turns invalid).
 */
export const AccountNodeState = named(
  'AccountNodeState',
  z.object({
    state: z.enum(['ok', 'invalid']),
    /** Last provider error, while invalid. */
    reason: z.string().nullable(),
    /** When the pair turned invalid. */
    invalid_at: Timestamp.nullable(),
    /** Last run on the node whose session authenticated (a result came back). */
    last_ok_at: Timestamp.nullable(),
    /** Last completed device login on the node (task 281). */
    last_login_at: Timestamp.nullable().optional(),
  }),
);
export type AccountNodeState = z.infer<typeof AccountNodeState>;

/**
 * Subscription plans (VM-970): Claude `pro`, `max_5x`, `max_20x` (Claude Code's `subscriptionType` + `rateLimitTier`),
 * Codex/ChatGPT `plus`, `pro`, `team`, `business`, `enterprise`, `edu` (the login's `chatgpt_plan_type`); free text
 * beyond these (an owner's own label). Lower-case, `[a-z0-9_]`.
 */
export const AccountPlan = z.string().regex(ACCOUNT_PLAN_PATTERN, 'lower-case letters, digits and _');

/** Number of account colours (task VM-348). */
export const ACCOUNT_COLORS = 64;
export const AccountColor = z
  .int()
  .min(0)
  .max(ACCOUNT_COLORS - 1);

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
    /**
     * Palette index of the account's colour (task VM-348, DESIGN "Account colours"): shown beside its name wherever an
     * account appears. A new account takes the first index no other account uses.
     */
    color: AccountColor,
    state: AccountState,
    /**
     * Switched on by the owner (VM-739): false = no new run (any mode) is placed on the account; runs already using it
     * keep going. Separate from `state`, which only the provider's answers set.
     */
    enabled: z.boolean(),
    limited_until: Timestamp.nullable(),
    usage_windows: z.object({ five_hour: UsageWindow, weekly: UsageWindow }),
    /** Provider-reported windows (task 528); null = unknown until the first session reports them. */
    provider_limits: ProviderLimits.nullable(),
    /** Empty = all projects. */
    allowed_projects: z.array(Ulid),
    /**
     * Vault secret with the account's credential (task 41): a Claude `setup-token` (subscription, delivered as
     * `CLAUDE_CODE_OAUTH_TOKEN`) or an API key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`). Null = node-local login in
     * `<node data>/accounts/<id>/` (Codex device login, Claude OAuth fallback; SPEC §17.30.1).
     */
    secret: SecretName.nullable(),
    /**
     * Read-only, set by the API (VM-1323): true when `secret` names a vault secret that does not exist (the doctor's
     * `account.<id>` check): runs on the account fail unless a node has its own login. Absent = the secret is there, the
     * account has none, or an older master.
     */
    secret_missing: z.boolean().optional(),
    /** Why the account is `invalid`/`exhausted` (last provider error), null otherwise. */
    state_reason: z.string().nullable(),
    /** Node-login state per node ULID (task 215); nodes without an entry are fine. */
    node_states: z.record(z.string(), AccountNodeState),
    /** Subscription plan (VM-970, {@link AccountPlan}); null = unknown. Absent from older masters. */
    plan: AccountPlan.nullable().optional(),
    /** Where the plan comes from: read from the provider's login on a node, or set by the owner (wins). */
    plan_source: z.enum(['provider', 'owner']).nullable().optional(),
    /**
     * Last time the provider accepted the account's credential (VM-2189): an API key checked on save or by a Test (the
     * free model list), or a session that authenticated. Null = never; with no node login proven either the account
     * shows `not checked` instead of `ok` ({@link accountUnchecked}). A new credential clears it.
     */
    checked_at: Timestamp.nullable().optional(),
    /**
     * When the owner last replaced the credential or set the refused account back to ok (VM-2249); null = never. A
     * session that started before it says nothing about the credential stored now.
     */
    credential_at: Timestamp.nullable().optional(),
  }),
  'A Claude or Codex login (SPEC §4.9)',
);
export type Account = z.infer<typeof Account>;

/**
 * An account nothing has proven yet (VM-2189): state `ok` only because nothing refused it — no key check, no session
 * that authenticated, no completed node login, no provider-reported limits. Shown as `not checked`; placement still uses it.
 */
export function accountUnchecked(
  a: Pick<Account, 'state' | 'provider_limits' | 'node_states' | 'nodes'> & { checked_at?: string | null | undefined },
): boolean {
  // A node login (`nodes`) was completed by the provider's CLI on that node: proven.
  if (a.state !== 'ok' || a.checked_at || a.provider_limits || a.nodes.length) return false;
  return !Object.values(a.node_states).some((s) => s.last_ok_at || s.last_login_at);
}

export const AccountCreate = named(
  'AccountCreate',
  z.object({
    provider: Provider,
    name: NonEmptyString,
    kind: AccountKind,
    priority: z.int().optional(),
    /** Palette index (task VM-348); omitted = the first one no other account uses. */
    color: AccountColor.optional(),
    /** Project ULIDs or slugs (stored as ULIDs); empty = all. */
    allowed_projects: z.array(NonEmptyString).optional(),
    secret: SecretName.optional(),
    /**
     * The credential itself (write-only, task 527): a Claude setup token or an API key. The master stores it in the
     * vault as `VIBEM_ACCOUNT_<NAME>` (no project scope; removed with the account) — instead of `secret`.
     */
    credential: z.string().trim().min(1).max(SECRET_VALUE_MAX).optional(),
    /**
     * An API key account: check the key first with the provider's model list (VM-2189; free, no tokens). A refused key
     * answers 422 `key_refused`, a provider that cannot be reached 422 `key_unchecked`, and nothing is created; send
     * again without `check` to add it anyway. An accepted key sets `checked_at`.
     */
    check: z.boolean().optional(),
  }),
);
export type AccountCreate = z.input<typeof AccountCreate>;

export const AccountPatch = named(
  'AccountPatch',
  z
    .object({
      name: NonEmptyString,
      priority: z.int(),
      /** Palette index 0–63 (task VM-348). */
      color: AccountColor,
      allowed_projects: z.array(NonEmptyString),
      secret: SecretName.nullable(),
      /**
       * A fresh credential (write-only, task 527; re-login of a vault account): replaces the value of the account's
       * vault secret, or creates `VIBEM_ACCOUNT_<NAME>` for an account without one. Sets the state back to `ok`.
       */
      credential: z.string().trim().min(1).max(SECRET_VALUE_MAX),
      /**
       * Only back to `ok` (after a re-login or a mistaken limit): clears `limited_until`, `state_reason` and every
       * node state — or, with `node`, only that node's login state (task 215).
       */
      state: z.literal('ok'),
      /** Switch the account off (false: placement skips it, running sessions finish) or on again (VM-739). */
      enabled: z.boolean(),
      /** Node name or ULID: `state: ok` applies to this node's login only. */
      node: NonEmptyString,
      /** The plan, set by the owner (VM-970; wins over the provider's); null = forget it (the provider's comes back). */
      plan: AccountPlan.nullable(),
    })
    .partial(),
);
export type AccountPatch = z.input<typeof AccountPatch>;

/** `POST /accounts/:id/login` body (task 281). */
export const AccountLoginRequest = named('AccountLoginRequest', z.object({ node: NonEmptyString }));
export type AccountLoginRequest = z.infer<typeof AccountLoginRequest>;

/** URL and one-time code of a device login running on a node (task 281). */
export const AccountLoginPrompt = named(
  'AccountLoginPrompt',
  z.object({
    account_id: Ulid,
    node_id: Ulid,
    node_name: z.string(),
    url: z.string(),
    code: z.string(),
    expires_at: Timestamp,
  }),
  'Open the URL, enter the code; the login finishes on the node (SPEC §17.30.1)',
);
export type AccountLoginPrompt = z.infer<typeof AccountLoginPrompt>;

/** `POST /accounts/:id/refresh-limits` body (task 541): optionally the node to ask; default a ready node that can. */
export const AccountRefreshRequest = named('AccountRefreshRequest', z.object({ node: NonEmptyString.optional() }));
export type AccountRefreshRequest = z.infer<typeof AccountRefreshRequest>;

/** Outcome of a limits refresh (task 541): one tiny provider call; `account.provider_limits` holds what it reported. */
export const AccountRefreshResult = named(
  'AccountRefreshResult',
  z.object({
    /** `ok`: the call answered (windows may still be empty — e.g. API keys report none); `failed`: see `reason`. */
    status: z.enum(['ok', 'failed']),
    reason: z.string().nullable(),
    node_id: Ulid,
    node_name: z.string(),
    /** Windows this call reported (also merged into the account's `provider_limits`). */
    windows: z.array(ProviderLimitWindow),
    account: Account,
  }),
  'A limits refresh: one cheap call (cheapest model, low effort, "reply OK") on a node (SPEC §17.30.1)',
);
export type AccountRefreshResult = z.infer<typeof AccountRefreshResult>;

/**
 * `POST /accounts/:id/check-login` (VM-2209): the owner's on-demand login check (VM-2208) of the vault credential and
 * each connected node holding the login, with calls that spend no limits. `refused` turned that login invalid.
 */
export const AccountLoginCheck = named(
  'AccountLoginCheck',
  z.object({
    /** null = the vault credential, checked by the master. */
    node_id: Ulid.nullable(),
    node_name: z.string().nullable(),
    /** `ok`: the provider accepted it; `refused`: expired or revoked (log in again); `unchecked`: nothing could tell. */
    status: z.enum(['ok', 'refused', 'unchecked']),
    reason: z.string().nullable(),
  }),
);
export type AccountLoginCheck = z.infer<typeof AccountLoginCheck>;

export const AccountLoginCheckResult = named(
  'AccountLoginCheckResult',
  z.object({
    account: Account,
    /** Empty: nothing to check (no vault credential, no connected node holding the login, or all of them invalid). */
    checks: z.array(AccountLoginCheck),
  }),
  "An account's login check: the vault credential and each connected node holding its login (VM-2209)",
);
export type AccountLoginCheckResult = z.infer<typeof AccountLoginCheckResult>;

/** A Claude model as Anthropic's Models API lists it (VM-2218; the fields VibeMachine uses). */
export const ProviderModel = named(
  'ProviderModel',
  z.object({
    id: z.string(),
    display_name: z.string(),
    created_at: z.string().nullable(),
    max_input_tokens: z.number().nullable(),
    max_tokens: z.number().nullable(),
  }),
);
export type ProviderModel = z.infer<typeof ProviderModel>;

export const ProviderModelList = named(
  'ProviderModelList',
  z.object({
    /** Last successful read; null = never, or no API-key account. */
    checked_at: Timestamp.nullable(),
    models: z.array(ProviderModel),
  }),
  "The provider's own model list, which the pickers merge into the maintained catalog (VM-2218)",
);
export type ProviderModelList = z.infer<typeof ProviderModelList>;

/** `POST /accounts/setup-token` body (task 545): optionally the node that runs `claude setup-token`. */
export const SetupTokenStart = named('SetupTokenStart', z.object({ node: NonEmptyString.optional() }));
export type SetupTokenStart = z.infer<typeof SetupTokenStart>;

/** A `claude setup-token` waiting on a node for the owner's sign-in (task 545). */
export const SetupTokenPrompt = named(
  'SetupTokenPrompt',
  z.object({
    login_id: Ulid,
    node_id: Ulid,
    node_name: z.string(),
    /** Claude's authorize URL: sign in there, then paste the code it shows. */
    url: z.string(),
    expires_at: Timestamp,
  }),
  'Open the URL, sign in with the Claude subscription, paste the code shown (SPEC §17.30.1)',
);
export type SetupTokenPrompt = z.infer<typeof SetupTokenPrompt>;

/**
 * `POST /accounts/setup-token/:login_id` body (task 545): the pasted code and where the token goes — a new Claude
 * subscription account (`create`) or an existing Claude account (`account`, re-login; replaces its credential like
 * `PATCH {credential}`). Exactly one of them.
 */
export const SetupTokenFinish = named(
  'SetupTokenFinish',
  z
    .object({
      code: z.string().trim().min(1).max(2000),
      account: NonEmptyString.optional(),
      create: z
        .object({
          name: NonEmptyString,
          priority: z.int().optional(),
          allowed_projects: z.array(NonEmptyString).optional(),
        })
        .optional(),
    })
    .refine((b) => (b.account === undefined) !== (b.create === undefined), {
      message: 'give exactly one of `account` (re-login) and `create` (new account)',
    }),
);
export type SetupTokenFinish = z.input<typeof SetupTokenFinish>;

/** Ranges of the Usage page's account section (VM-1008). */
export const ACCOUNT_USAGE_RANGES = ['24h', '7d', '30d'] as const;
export type AccountUsageRange = (typeof ACCOUNT_USAGE_RANGES)[number];

export const AccountUsageQuery = named(
  'AccountUsageQuery',
  z.object({
    range: z.enum(ACCOUNT_USAGE_RANGES).default('7d'),
    /** A custom period instead of the range (VM-1012); `until` defaults to now. */
    since: z.iso.datetime().optional(),
    until: z.iso.datetime().optional(),
  }),
);
export type AccountUsageQuery = z.input<typeof AccountUsageQuery>;

/**
 * A window's room against the work in flight and waiting (VM-1808): `room_usd` = the estimated capacity left minus
 * what the account's runs in flight are still expected to spend; `queue_usd` = the expected cost of the ready tasks
 * of the projects whose dev runs may use the account (by task size, from past runs); `runs_left` = how many runs of
 * the usual cost still fit; `queue_fits` = whether the waiting work fits before the window resets.
 */
export const AccountWindowOutlook = named(
  'AccountWindowOutlook',
  z.object({
    room_usd: z.number().min(0),
    in_flight_usd: z.number().min(0),
    queue_usd: z.number().min(0).nullable(),
    queue_tasks: z.int().min(0),
    runs_left: z.int().min(0).nullable(),
    queue_fits: z.boolean().nullable(),
  }),
);
export type AccountWindowOutlook = z.infer<typeof AccountWindowOutlook>;

/** One of an account's limit windows now (VM-1008). */
export const AccountUsageWindow = named(
  'AccountUsageWindow',
  z.object({
    key: z.enum(['five_hour', 'weekly']),
    /** Provider-reported use 0–1 (0 after a reported reset passed); null = never reported. */
    utilization: z.number().min(0).nullable(),
    resets_at: Timestamp.nullable(),
    status: z.string().nullable(),
    /** VibeMachine's cost in the window (USD). */
    used_usd: z.number().min(0),
    /** Estimated cost one window holds (VM-969); null = not enough use yet. */
    capacity_usd: z.number().min(0).nullable(),
    /** When it runs out at the current pace; null = no pace yet. */
    forecast: z.object({ exhaust_at: Timestamp, resets_first: z.boolean() }).nullable(),
    /** Room against the work in flight and waiting (VM-1808); null/absent = no capacity or use reported yet. */
    outlook: AccountWindowOutlook.nullable().optional(),
  }),
);
export type AccountUsageWindow = z.infer<typeof AccountUsageWindow>;

/** One history bucket: the highest use of each window and the minutes limited. */
export const AccountUsageSample = named(
  'AccountUsageSample',
  z.object({
    at: Timestamp,
    five_hour: z.number().min(0).nullable(),
    weekly: z.number().min(0).nullable(),
    limited_min: z.int().min(0),
  }),
);
export type AccountUsageSample = z.infer<typeof AccountUsageSample>;

export const AccountUsage = named(
  'AccountUsage',
  z.object({
    id: Ulid,
    name: z.string(),
    provider: Provider,
    kind: AccountKind,
    color: AccountColor,
    state: AccountState,
    enabled: z.boolean(),
    plan: AccountPlan.nullable(),
    plan_source: z.enum(['provider', 'owner']).nullable(),
    /** At its limit until then (stored or provider-reported), else null. */
    limited_until: Timestamp.nullable(),
    /** When the provider last reported its windows; null = never. */
    limits_at: Timestamp.nullable(),
    windows: z.array(AccountUsageWindow),
    history: z.array(AccountUsageSample),
    /** Minutes at the limit in the range. */
    limited_min: z.int().min(0),
    /** Work runs on the account (every project) that ended in the range, those that ended `limited` and limit waits (VM-1811). */
    limited_runs: LimitedRuns.optional(),
  }),
);
export type AccountUsage = z.infer<typeof AccountUsage>;

export const AccountUsageReport = named(
  'AccountUsageReport',
  z.object({
    /** `custom` = a `since`/`until` period (VM-1012). */
    range: z.enum([...ACCOUNT_USAGE_RANGES, 'custom']),
    since: Timestamp,
    until: Timestamp,
    /** History bucket length (s): 15 min up to 2 days, 1 h up to 10, 4 h up to 45, else 1 day. */
    step_s: z.int(),
    accounts: z.array(AccountUsage),
  }),
);
export type AccountUsageReport = z.infer<typeof AccountUsageReport>;
