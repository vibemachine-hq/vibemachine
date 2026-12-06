import { z } from 'zod';
import { NonEmptyString, Provider, Timestamp, Ulid, Version } from './common.js';
import { SECRET_VALUE_MAX, SecretName } from './misc.js';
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

/** Our usage windows (`usage_windows`) and the provider windows they follow (VM-969). */
export const USAGE_WINDOWS = {
  five_hour: { spanMs: 5 * 3_600_000, provider: ['five_hour', 'primary'] },
  weekly: { spanMs: 7 * 24 * 3_600_000, provider: ['seven_day', 'secondary'] },
} as const;
export type UsageWindowKey = keyof typeof USAGE_WINDOWS;

/** Below this provider utilization our usage is too small a sample to estimate a window's capacity (VM-969). */
export const CAPACITY_MIN_UTILIZATION = 0.1;
/** Our window counts as aligned with the provider's when their starts differ by at most this (VM-969). */
export const WINDOW_ALIGN_TOLERANCE_MS = 60_000;

/** The provider window behind one of our usage windows (`five_hour`/`primary`, `seven_day`/`secondary`). */
export function providerWindowOf(
  limits: ProviderLimits | null | undefined,
  key: UsageWindowKey,
): ProviderLimitWindow | undefined {
  const names: readonly string[] = USAGE_WINDOWS[key].provider;
  return limits?.windows.find((w) => names.includes(w.name));
}

/**
 * When the provider's current window started (VM-969): its reset minus its length (the provider's `window_minutes`
 * when it says, else 5 h / 7 days); null when unknown or the reported reset has passed (a new window began since).
 */
export function providerWindowStart(
  limits: ProviderLimits | null | undefined,
  key: UsageWindowKey,
  now: number,
): number | null {
  const w = providerWindowOf(limits, key);
  const reset = w?.resets_at ? Date.parse(w.resets_at) : NaN;
  if (!w || !Number.isFinite(reset) || reset <= now) return null;
  const span = w.window_minutes ? w.window_minutes * 60_000 : USAGE_WINDOWS[key].spanMs;
  return reset - span;
}

/**
 * Estimated cost (USD) one provider window of the account holds (VM-969): our cost in the window / the provider's
 * utilization — only from {@link CAPACITY_MIN_UTILIZATION}, while the reported window has not reset, and when our
 * window starts with the provider's (or inside it, for counts from before the alignment); null otherwise.
 */
export function windowCapacity(
  a: { provider_limits?: ProviderLimits | null; usage_windows: Record<UsageWindowKey, UsageWindow> },
  key: UsageWindowKey,
  now: number,
): number | null {
  const w = providerWindowOf(a.provider_limits, key);
  const start = providerWindowStart(a.provider_limits, key, now);
  const ours = a.usage_windows[key];
  if (!w || start === null || !ours?.window_start) return null;
  if (Date.parse(ours.window_start) < start - WINDOW_ALIGN_TOLERANCE_MS) return null;
  const u = Math.min(1, w.utilization);
  return u >= CAPACITY_MIN_UTILIZATION && ours.cost_usd > 0 ? ours.cost_usd / u : null;
}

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
export const AccountPlan = z.string().regex(/^[a-z0-9_]{1,32}$/, 'lower-case letters, digits and _');

/**
 * Nominal usage capacity of a plan relative to the provider's base plan (VM-970): what the account strategy assumes
 * before VibeMachine has measured a window's capacity (Claude Max 5x/20x: 5 and 20 times Pro; ChatGPT Pro about 6 times
 * Plus). Unknown plans have none.
 */
export const PLAN_CAPACITY_RATIO: Record<string, number> = {
  pro: 1,
  max_5x: 5,
  max_20x: 20,
  plus: 1,
  team: 1,
  business: 1,
  edu: 1,
  enterprise: 1,
};
/** ChatGPT Pro (Codex) differs from Claude Pro: its ratio against Plus. */
export const CODEX_PLAN_CAPACITY_RATIO: Record<string, number> = { ...PLAN_CAPACITY_RATIO, pro: 6 };

/** The nominal capacity ratio of an account's plan (VM-970), null when the plan is unknown. */
export function planRatio(a: { provider: string; plan?: string | null }): number | null {
  if (!a.plan) return null;
  const table = a.provider === 'codex' ? CODEX_PLAN_CAPACITY_RATIO : PLAN_CAPACITY_RATIO;
  return table[a.plan] ?? null;
}

/** `max_20x` → `Max 20x`, `pro` → `Pro` (VM-970). */
export function planLabel(plan: string): string {
  return plan
    .split('_')
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
}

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
    /** Why the account is `invalid`/`exhausted` (last provider error), null otherwise. */
    state_reason: z.string().nullable(),
    /** Node-login state per node ULID (task 215); nodes without an entry are fine. */
    node_states: z.record(z.string(), AccountNodeState),
    /** Subscription plan (VM-970, {@link AccountPlan}); null = unknown. Absent from older masters. */
    plan: AccountPlan.nullable().optional(),
    /** Where the plan comes from: read from the provider's login on a node, or set by the owner (wins). */
    plan_source: z.enum(['provider', 'owner']).nullable().optional(),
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
