/**
 * Live smoke tests for cloud providers (SPEC §17.44.9 item 3, task VM-822): one cheap, read-only authenticated call
 * per provider (GitHub/GHCR, GitLab.com, Bitbucket, Docker Hub, Jira Cloud, Slack, Discord, Telegram, Gemini,
 * OpenRouter), run **by the master** (principle 1: provider tokens never enter run containers) with the owner's
 * test-account tokens from the vault under fixed names (`LIVE_SMOKE_PROVIDERS`, e.g. `SMOKE_GITHUB_TOKEN`).
 *
 * - A provider whose secrets are missing is skipped; the run keeps **one owner-check item** (`owner_task`, key
 *   `live-smoke:tokens`) naming the missing secrets and the `vibem secret set` commands. A run over every provider
 *   with nothing missing resolves it.
 * - A failing provider raises one `health` item (`live-smoke:failing`), resolved by the next full run without failures.
 * - **Never the owner's main accounts**: a smoke secret whose value equals a secret that an integration, git provider,
 *   account or setting uses is refused, without a call.
 * - Results and errors are scrubbed of the tokens; the calls spend nothing (no completions, no writes).
 * - Never part of the gate: on demand (`vibem integration smoke`, `POST /integrations/smoke`) or nightly through a
 *   schedule (`action: {kind: integration_smoke}`).
 */
import {
  DEFAULT_CONFIG,
  LIVE_SMOKE_PAID,
  LIVE_SMOKE_PROVIDER_IDS,
  LIVE_SMOKE_PROVIDERS,
  type LiveSmokePaidProvider,
  type InboxItem,
  type JsonObject,
  type LiveSmokeProvider,
  type LiveSmokeReport,
  type LiveSmokeResult,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { fetchFailure, type FetchLike } from '../git/fetch.js';
import { HealthItems } from '../inbox/health.js';
import type { SecretVault } from '../secrets/index.js';

export const LIVE_SMOKE_TOKENS_KEY = 'live-smoke:tokens';
export const LIVE_SMOKE_FAILING_KEY = 'live-smoke:failing';
const TIMEOUT_MS = 10_000;
const TEXT_MAX = 500;
const UA = 'vibemachine-live-smoke';

export interface SmokeOutcome {
  ok: boolean;
  identity?: string | null;
  detail?: string | null;
  error?: string | null;
  /** What the call cost (USD) on a paid API (task VM-861); the master's ledger counts it toward the spend cap. */
  cost_usd?: number;
}

export interface SmokeContext {
  fetch: FetchLike;
  /** A resolved secret value; null when unset (only optional secrets can be null here). */
  secret(name: string): string | null;
}

export type SmokeCheck = (ctx: SmokeContext) => Promise<SmokeOutcome>;

/**
 * What a paid API's test account has spent so far (USD), read before its check (task VM-861); null = the provider has
 * no meter (the master's ledger counts instead). Throwing = unknown.
 */
export type SpendMeter = (ctx: SmokeContext) => Promise<number | null>;

interface Answer {
  status: number;
  json: Record<string, unknown> | null;
}

async function call(ctx: SmokeContext, url: string, init: RequestInit = {}): Promise<Answer> {
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      ...init,
      headers: { 'user-agent': UA, accept: 'application/json', ...(init.headers as Record<string, string>) },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new SmokeError(fetchFailure(err, TIMEOUT_MS));
  }
  const text = await res.text().catch(() => '');
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  return { status: res.status, json };
}

class SmokeError extends Error {}

/** 2xx → the answer; 401/403 → "token rejected"; anything else → "answered <status>". */
function expectOk(a: Answer): Answer {
  if (a.status === 401 || a.status === 403) throw new SmokeError(`token rejected (${a.status})`);
  if (a.status < 200 || a.status > 299) throw new SmokeError(`answered ${a.status}`);
  return a;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const need = (ctx: SmokeContext, name: string): string => {
  const v = ctx.secret(name);
  if (!v) throw new SmokeError(`secret ${name} is empty`);
  return v;
};

async function githubLogin(ctx: SmokeContext): Promise<{ login: string; scopes: string | null }> {
  const res = await ctx
    .fetch('https://api.github.com/user', {
      headers: {
        'user-agent': UA,
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${need(ctx, 'SMOKE_GITHUB_TOKEN')}`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    .catch((err: unknown) => {
      throw new SmokeError(fetchFailure(err, TIMEOUT_MS));
    });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  expectOk({ status: res.status, json: body });
  const login = str(body?.login);
  if (!login) throw new SmokeError('no login in the answer');
  return { login, scopes: res.headers.get('x-oauth-scopes') };
}

/** The checks: read-only, no spend. Replaceable per provider in tests. */
export const LIVE_SMOKE_CHECKS: Record<LiveSmokeProvider, SmokeCheck> = {
  async github(ctx) {
    const { login, scopes } = await githubLogin(ctx);
    return {
      ok: true,
      identity: login,
      detail: scopes === null ? 'fine-grained token' : `scopes: ${scopes || 'none'}`,
    };
  },
  async ghcr(ctx) {
    const { login } = await githubLogin(ctx);
    const scope = encodeURIComponent(`repository:${login.toLowerCase()}/vibem-smoke:pull`);
    expectOk(
      await call(ctx, `https://ghcr.io/token?service=ghcr.io&scope=${scope}`, {
        headers: { authorization: basic(login, need(ctx, 'SMOKE_GITHUB_TOKEN')) },
      }),
    );
    return { ok: true, identity: login, detail: 'registry login accepted' };
  },
  async gitlab(ctx) {
    const a = expectOk(
      await call(ctx, 'https://gitlab.com/api/v4/user', {
        headers: { 'private-token': need(ctx, 'SMOKE_GITLAB_TOKEN') },
      }),
    );
    return { ok: true, identity: str(a.json?.username) };
  },
  async codeberg(ctx) {
    // Forgejo's API (VM-829): the token user, like the forgejo adapter's own first authenticated call.
    const a = expectOk(
      await call(ctx, 'https://codeberg.org/api/v1/user', {
        headers: { authorization: `token ${need(ctx, 'SMOKE_CODEBERG_TOKEN')}` },
      }),
    );
    return { ok: true, identity: str(a.json?.login) };
  },
  async bitbucket(ctx) {
    const token = need(ctx, 'SMOKE_BITBUCKET_TOKEN');
    const user = ctx.secret('SMOKE_BITBUCKET_USER');
    const a = expectOk(
      await call(ctx, 'https://api.bitbucket.org/2.0/user', {
        headers: { authorization: user ? basic(user, token) : `Bearer ${token}` },
      }),
    );
    return { ok: true, identity: str(a.json?.username) ?? str(a.json?.display_name) };
  },
  async dockerhub(ctx) {
    const user = need(ctx, 'SMOKE_DOCKERHUB_USER');
    expectOk(
      await call(ctx, 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/alpine:pull', {
        headers: { authorization: basic(user, need(ctx, 'SMOKE_DOCKERHUB_TOKEN')) },
      }),
    );
    return { ok: true, identity: user, detail: 'registry login accepted' };
  },
  async jira(ctx) {
    const site = need(ctx, 'SMOKE_JIRA_SITE').replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9-]+\.atlassian\.net$/i.test(site)) {
      throw new SmokeError('SMOKE_JIRA_SITE must be https://<site>.atlassian.net');
    }
    const a = expectOk(
      await call(ctx, `${site}/rest/api/3/myself`, {
        headers: { authorization: basic(need(ctx, 'SMOKE_JIRA_EMAIL'), need(ctx, 'SMOKE_JIRA_TOKEN')) },
      }),
    );
    return { ok: true, identity: str(a.json?.displayName) ?? str(a.json?.accountId) };
  },
  async slack(ctx) {
    const a = expectOk(
      await call(ctx, 'https://slack.com/api/auth.test', {
        method: 'POST',
        headers: { authorization: `Bearer ${need(ctx, 'SMOKE_SLACK_TOKEN')}` },
      }),
    );
    // Slack answers 200 with {ok: false, error: "invalid_auth"}.
    if (a.json?.ok !== true) throw new SmokeError(`slack: ${str(a.json?.error) ?? 'not ok'}`);
    const user = str(a.json.user);
    const team = str(a.json.team);
    return { ok: true, identity: user && team ? `${user} @ ${team}` : (user ?? team) };
  },
  async discord(ctx) {
    const a = expectOk(
      await call(ctx, 'https://discord.com/api/v10/users/@me', {
        headers: { authorization: `Bot ${need(ctx, 'SMOKE_DISCORD_BOT_TOKEN')}` },
      }),
    );
    return { ok: true, identity: str(a.json?.username) };
  },
  async telegram(ctx) {
    // The token is part of the URL: fetchFailure never echoes it, and the service scrubs every text anyway.
    const a = expectOk(await call(ctx, `https://api.telegram.org/bot${need(ctx, 'SMOKE_TELEGRAM_BOT_TOKEN')}/getMe`));
    const result = a.json?.result as Record<string, unknown> | undefined;
    return { ok: true, identity: str(result?.username) };
  },
  async gemini(ctx) {
    const a = expectOk(
      await call(ctx, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
        headers: { 'x-goog-api-key': need(ctx, 'SMOKE_GEMINI_API_KEY') },
      }),
    );
    const models = Array.isArray(a.json?.models) ? (a.json.models as Record<string, unknown>[]) : [];
    return { ok: true, detail: models.length ? `models listed (e.g. ${str(models[0]?.name) ?? '?'})` : 'no models' };
  },
  async openrouter(ctx) {
    const a = expectOk(
      await call(ctx, 'https://openrouter.ai/api/v1/key', {
        headers: { authorization: `Bearer ${need(ctx, 'SMOKE_OPENROUTER_API_KEY')}` },
      }),
    );
    const data = (a.json?.data ?? {}) as Record<string, unknown>;
    const limit = typeof data.limit === 'number' ? `spend cap ${data.limit}` : 'no spend cap on this key';
    const usage = typeof data.usage === 'number' ? `, used ${data.usage}` : '';
    return { ok: true, identity: str(data.label), detail: `${limit}${usage}` };
  },
};

/**
 * The providers' own spend meters (task VM-861): OpenRouter reports the key's usage (USD credits, read-only, free).
 * Gemini has no usage API: the master's ledger of smoke costs counts for it.
 */
export const LIVE_SMOKE_METERS: Partial<Record<LiveSmokePaidProvider, SpendMeter>> = {
  async openrouter(ctx) {
    const a = expectOk(
      await call(ctx, 'https://openrouter.ai/api/v1/key', {
        headers: { authorization: `Bearer ${need(ctx, 'SMOKE_OPENROUTER_API_KEY')}` },
      }),
    );
    const usage = (a.json?.data as Record<string, unknown> | undefined)?.usage;
    return typeof usage === 'number' && usage >= 0 ? usage : null;
  },
};

/** USD to two decimals (`$0.42`). */
const usd = (n: number) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;

export interface LiveSmokeDeps {
  vault?: Pick<SecretVault, 'get' | 'reveal'>;
  repos: Pick<Repositories, 'inbox'> & Partial<Pick<Repositories, 'events'>>;
  /** `integrations.smoke_spend_cap_usd` of the global config (task VM-861); absent = the defaults. */
  spendCaps?: () => Record<LiveSmokePaidProvider, number>;
  /** Replaces the providers' spend meters (tests: a fake meter). */
  meters?: Partial<Record<LiveSmokePaidProvider, SpendMeter>>;
  events?: EventBus;
  fetch?: FetchLike;
  /** Every secret something uses, with who uses it (InlineSecrets.uses): the main-account guard. */
  usedSecrets?: () => Iterable<[string, readonly { label: string }[]]>;
  redact?: (text: string) => string;
  now?: () => number;
  checks?: Partial<Record<LiveSmokeProvider, SmokeCheck>>;
}

export class LiveSmokeService {
  private running = false;
  private lastReport: LiveSmokeReport | null = null;

  constructor(private readonly deps: LiveSmokeDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The newest report since the master started (null before the first run). */
  last(): LiveSmokeReport | null {
    return this.lastReport;
  }

  private has(name: string): boolean {
    return this.deps.vault?.get(name) !== undefined;
  }

  private value(name: string): string | null {
    if (!this.has(name)) return null;
    try {
      return this.deps.vault!.reveal(name);
    } catch {
      return null;
    }
  }

  /** Values of the secrets that something other than live smoke uses, with their users (for the guard). */
  private mainValues(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [name, users] of this.deps.usedSecrets?.() ?? []) {
      if (name.startsWith('SMOKE_')) continue;
      const v = this.value(name);
      if (v && v.length >= 8) out.set(v, `${name} (${users.map((u) => u.label).join(', ') || 'in use'})`);
    }
    return out;
  }

  private scrub(text: string | null | undefined, values: readonly string[]): string | null {
    if (text == null) return null;
    let out = text;
    for (const v of values) if (v.length >= 4) out = out.split(v).join('***');
    if (this.deps.redact) out = this.deps.redact(out);
    return out.slice(0, TEXT_MAX);
  }

  async run(providers: readonly LiveSmokeProvider[] | undefined, actor: string): Promise<LiveSmokeReport> {
    if (this.running) throw HttpError.conflict('a live smoke run is already in progress');
    this.running = true;
    try {
      return await this.runNow(providers?.length ? [...new Set(providers)] : LIVE_SMOKE_PROVIDER_IDS, actor);
    } finally {
      this.running = false;
    }
  }

  private async runNow(providers: readonly LiveSmokeProvider[], actor: string): Promise<LiveSmokeReport> {
    const started = new Date(this.now()).toISOString();
    const main = this.mainValues();
    const fetchFn: FetchLike = this.deps.fetch ?? ((url, init) => fetch(url, init));
    const results = await Promise.all(
      providers.map(async (provider): Promise<LiveSmokeResult> => {
        const spec = LIVE_SMOKE_PROVIDERS[provider];
        const base = { provider, label: spec.label, identity: null, detail: null, error: null, ms: 0 };
        const missing = spec.secrets.filter((s) => !this.has(s));
        if (missing.length) return { ...base, status: 'skipped', missing_secrets: missing };
        const names = [...spec.secrets, ...spec.optional];
        const values = new Map<string, string | null>(names.map((n) => [n, this.value(n)]));
        const secrets = [...values.values()].filter((v): v is string => !!v);
        for (const [name, v] of values) {
          const user = v ? main.get(v) : undefined;
          if (user) {
            return {
              ...base,
              status: 'refused',
              missing_secrets: [],
              error: `${name} holds the same value as ${user}: live smoke uses test accounts only, never main ones`,
            };
          }
        }
        const ctx: SmokeContext = { fetch: fetchFn, secret: (n) => values.get(n) ?? null };
        // Paid APIs (VM-861): read the spend first; at the cap the provider is not called.
        const spend = isPaid(provider) ? await this.spend(provider, ctx) : undefined;
        if (spend && spend.spent_usd !== null && spend.spent_usd >= spend.cap_usd) {
          return {
            ...base,
            status: 'capped',
            missing_secrets: [],
            spend,
            error:
              `spend cap reached: the test account has spent ${usd(spend.spent_usd)} of ${usd(spend.cap_usd)} ` +
              `(integrations.smoke_spend_cap_usd.${provider}); not called`,
          };
        }
        const check = this.deps.checks?.[provider] ?? LIVE_SMOKE_CHECKS[provider];
        const t0 = this.now();
        let outcome: SmokeOutcome;
        try {
          outcome = await check(ctx);
        } catch (err) {
          outcome = { ok: false, error: err instanceof SmokeError ? err.message : 'check failed unexpectedly' };
        }
        const cost = typeof outcome.cost_usd === 'number' && outcome.cost_usd > 0 ? outcome.cost_usd : 0;
        return {
          ...base,
          status: outcome.ok ? 'ok' : 'failed',
          missing_secrets: [],
          identity: this.scrub(outcome.identity, secrets),
          detail: this.scrub(outcome.detail, secrets),
          error: outcome.ok ? null : (this.scrub(outcome.error, secrets) ?? 'failed'),
          ms: Math.max(0, this.now() - t0),
          ...(spend ? { spend } : {}),
          ...(cost ? { cost_usd: cost } : {}),
        };
      }),
    );
    const count = (s: LiveSmokeResult['status']) => results.filter((r) => r.status === s).length;
    const report: LiveSmokeReport = {
      started_at: started,
      finished_at: new Date(this.now()).toISOString(),
      actor,
      ok: count('ok'),
      failed: count('failed'),
      skipped: count('skipped'),
      refused: count('refused'),
      capped: count('capped'),
      results,
    };
    const full = LIVE_SMOKE_PROVIDER_IDS.every((p) => providers.includes(p));
    this.tokensItem(results, full);
    this.failingItem(results, full);
    this.lastReport = report;
    this.deps.events?.publish({
      type: 'integration.smoke',
      actor,
      summary:
        `live smoke: ${report.ok} ok, ${report.failed} failed, ${report.skipped} skipped, ${report.refused} refused` +
        (report.capped ? `, ${report.capped} capped` : ''),
      data: report as unknown as JsonObject,
    });
    return report;
  }

  /**
   * A paid API's spend against its cap (VM-861): the provider's meter when it has one, else the master's ledger (costs
   * that smoke checks reported this calendar month, from the `integration.smoke` events). An unknown spend
   * (`spent_usd: null`) does not stop the check: the calls are read-only and free today.
   */
  private async spend(
    provider: LiveSmokePaidProvider,
    ctx: SmokeContext,
  ): Promise<{ spent_usd: number | null; cap_usd: number }> {
    const cap = (this.deps.spendCaps?.() ?? DEFAULT_CONFIG.integrations.smoke_spend_cap_usd)[provider];
    const meter = this.deps.meters?.[provider] ?? LIVE_SMOKE_METERS[provider];
    let spent: number | null = null;
    if (meter) {
      try {
        spent = await meter(ctx);
      } catch {
        spent = null;
      }
    }
    return { spent_usd: spent ?? this.ledger(provider), cap_usd: cap };
  }

  /** Smoke costs of `provider` recorded this calendar month (UTC), or null without an event log. */
  private ledger(provider: LiveSmokeProvider): number | null {
    const events = this.deps.repos.events;
    if (!events) return null;
    const d = new Date(this.now());
    const since = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
    let sum = 0;
    for (const e of events.list({ type: 'integration.smoke', since, limit: 10_000 })) {
      const results = (e.data as { results?: { provider?: string; cost_usd?: number }[] } | null)?.results ?? [];
      for (const r of results) if (r.provider === provider && typeof r.cost_usd === 'number') sum += r.cost_usd;
    }
    return sum;
  }

  private openTokensItem(): InboxItem | undefined {
    return this.deps.repos.inbox
      .list({ status: 'open', type: 'owner_task' })
      .find((i) => i.dedup_key === LIVE_SMOKE_TOKENS_KEY);
  }

  /** One owner-check item naming the missing test-account secrets; resolved by a full run with none missing. */
  private tokensItem(results: readonly LiveSmokeResult[], full: boolean): void {
    const skipped = results.filter((r) => r.status === 'skipped');
    const open = this.openTokensItem();
    if (!skipped.length) {
      if (open && full) {
        const item = this.deps.repos.inbox.update(open.id, {
          status: 'resolved',
          context: `${open.context}\n\nEvery live smoke test now has its tokens.`,
        });
        this.deps.events?.publish({
          type: 'inbox.resolved',
          actor: 'system',
          summary: `${open.title} (tokens present)`,
          data: (item ?? open) as unknown as JsonObject,
        });
      }
      return;
    }
    const names = [...new Set(skipped.flatMap((r) => r.missing_secrets))];
    const title = `Live smoke: ${skipped.length} provider${skipped.length === 1 ? '' : 's'} need test-account tokens`;
    const context = [
      'Live smoke tests of cloud integrations (SPEC §17.44.9, task VM-822) skipped these providers because their',
      'secrets are not in the vault. Create **test accounts** (never your main accounts: the run refuses a token that',
      'any integration, provider or account already uses), give paid APIs a spend cap, then store each token:',
      '',
      ...skipped.map((r) => `- ${r.label} (${r.provider}): ${r.missing_secrets.join(', ')}`),
      '',
      ...names.map((n) => `    vibem secret set ${n}    # value from stdin`),
      '',
      'Then run `vibem integration smoke` (or wait for the nightly schedule). This item resolves once a run over every',
      'provider finds all tokens.',
    ].join('\n');
    if (open) {
      if (full && (open.context !== context || open.title !== title)) {
        this.deps.repos.inbox.update(open.id, { title, context });
      }
      return;
    }
    const item = this.deps.repos.inbox.create({
      type: 'owner_task',
      title,
      context,
      urgency: 'low',
      dedup_key: LIVE_SMOKE_TOKENS_KEY,
      created_by: 'system',
    });
    this.deps.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      summary: item.title,
      data: item as unknown as JsonObject,
    });
  }

  /** One health item while providers fail (or hold main-account tokens); resolved by a full run without failures. */
  private failingItem(results: readonly LiveSmokeResult[], full: boolean): void {
    const health = new HealthItems({ repos: this.deps.repos, events: this.deps.events, now: () => this.now() });
    const bad = results.filter((r) => r.status === 'failed' || r.status === 'refused');
    if (!bad.length) {
      if (full) health.resolve(LIVE_SMOKE_FAILING_KEY, 'every live smoke test passed');
      return;
    }
    health.raise({
      key: LIVE_SMOKE_FAILING_KEY,
      title: `Live smoke failing: ${bad.map((r) => r.label).join(', ')}`,
      context: [
        'Live smoke tests of cloud integrations (task VM-822) failed:',
        '',
        ...bad.map((r) => `- ${r.label}: ${r.error ?? r.status}`),
        '',
        'Check the test account and its token, then `vibem integration smoke <provider>`.',
      ].join('\n'),
      urgency: 'low',
    });
  }
}

function isPaid(p: LiveSmokeProvider): p is LiveSmokePaidProvider {
  return (LIVE_SMOKE_PAID as readonly string[]).includes(p);
}
