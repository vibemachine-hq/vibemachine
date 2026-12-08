/**
 * Claude, Codex, Gemini and OpenRouter accounts as AI integrations (SPEC §17.44, tasks VM-824, VM-1155, VM-1313): the
 * `claude`, `codex`, `gemini` and `openrouter` integration adapters (Gemini and OpenRouter accounts are API keys only;
 * their runs go through opencode).
 * The account (same id as its integration row, VM-819) stays what runs are placed on — selection, session env, state
 * from transcripts and re-login items are the account service's — so the adapter only reports on it:
 *
 * - `test`: the account's state, its node logins and, for an API key, the provider's model list (a free, authenticated
 *   call that spends no limits). OpenRouter's is the key itself (`GET /api/v1/key`): label and credits, which go to the
 *   account (`credits` limit window; used-up credits = `exhausted`). A subscription is checked by the CLI on a node; the master has nothing to call.
 * - `health`: the account state only, never the network (the periodic pass must not call providers from every master,
 *   test masters included): `invalid` is failing. A key the provider refuses on a Test makes the account `invalid`
 *   (VM-1351), so health follows without polling the provider. The account raises its own re-login item, so the integration service
 *   raises none for rows mirrored from accounts.
 */
import type {
  IntegrationAdapter,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationTestOutcome,
} from '@vibem/shared';
import { OpenrouterSettings, type Account, type IntegrationCapability, type IntegrationKind } from '@vibem/shared';
import type { ZodType } from 'zod';
import type { ProviderCredits } from '../accounts/service.js';

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; ok: boolean; json?: () => Promise<unknown> }>;

export interface AccountAdapterOptions {
  /** The account of an integration row (same id); undefined for a draft or a removed account. */
  account: (id: string) => Account | undefined;
  fetch?: FetchLike;
  /** Per call; default 10 s. */
  timeoutMs?: number;
  /** A key's credits the provider reported (OpenRouter, VM-1313), for the account of the integration row. */
  credits?: (accountId: string, credits: ProviderCredits) => void;
  /**
   * The provider refused the account's API key on a Test (401/403, VM-1351): the account turns `invalid` like after a
   * refused run, so its integration health stays failing until a fresh key is stored.
   */
  refused?: (accountId: string, reason: string) => void;
}

type AiProvider = 'claude' | 'codex' | 'gemini' | 'openrouter';

/** The provider's model list: cheapest authenticated call of each API. */
const MODELS: Record<AiProvider, { url: string; headers: (key: string) => Record<string, string> }> = {
  claude: {
    url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  },
  codex: {
    url: 'https://api.openai.com/v1/models',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
  },
  // Gemini API (VM-1155): the key in `x-goog-api-key`, as opencode sends it.
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    headers: (key) => ({ 'x-goog-api-key': key }),
  },
  // OpenRouter (VM-1313): the key's own record — label, credit limit, what is left — free and authenticated.
  openrouter: {
    url: 'https://openrouter.ai/api/v1/key',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
  },
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Start of the next daily/weekly/monthly period of an OpenRouter key limit (UTC midnight; weeks start on Monday). */
export function nextLimitReset(reset: unknown, now: Date): string | null {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (reset === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (reset === 'weekly') d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
  else if (reset === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1, 1);
  else return null;
  return d.toISOString();
}

/** `GET /api/v1/key` → label and credits (`data.limit`, `limit_remaining`, `usage`, `limit_reset`); null if unparsable. */
export function openrouterKey(body: unknown, now: Date): { label: string | null; credits: ProviderCredits } | null {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data !== 'object') return null;
  const limit = num(data.limit);
  return {
    label: typeof data.label === 'string' && data.label ? data.label : null,
    credits: {
      limit,
      remaining: limit === null ? null : num(data.limit_remaining),
      usage: num(data.usage) ?? 0,
      resetsAt: limit === null ? null : nextLimitReset(data.limit_reset, now),
    },
  };
}

/** `$4.20 left of $10.00 (resets monthly)` / `no credit limit · $1.23 used`. */
export function creditsText(c: ProviderCredits): string {
  const usd = (n: number) => '$' + n.toFixed(2);
  if (c.limit === null) return `no credit limit · ${usd(c.usage)} used`;
  const left = c.remaining ?? Math.max(0, c.limit - c.usage);
  return `${usd(left)} left of ${usd(c.limit)}` + (c.resetsAt ? ` (next reset ${c.resetsAt.slice(0, 10)})` : '');
}

const cap = (name: string, ok: boolean, detail: string | null = null): IntegrationCapability => ({
  name,
  ok,
  missing_scopes: [],
  detail,
});

/** `api_key` from the row's settings (`account_kind`, VM-819), else from the account, else by the credential. */
function kindOf(cfg: IntegrationConfig, account: Account | undefined): 'api_key' | 'subscription' {
  const k = cfg.settings.account_kind;
  if (k === 'api_key' || k === 'subscription') return k;
  if (account) return account.kind;
  return cfg.auth.secret ? 'api_key' : 'subscription';
}

/** Short identity: `api key`, `subscription · max_5x`. */
function identityOf(kind: 'api_key' | 'subscription', account: Account | undefined): string {
  if (kind === 'api_key') return 'api key';
  return account?.plan ? `subscription · ${account.plan}` : 'subscription';
}

export class AccountIntegrationAdapter implements IntegrationAdapter {
  readonly kinds: readonly IntegrationKind[] = ['ai'];
  readonly authMethods = ['token', 'device_login', 'none'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = false;
  /** OpenRouter's routing settings (VM-1314): strict, so an unknown key or a list with a preset is a 400. */
  readonly settingsSchema: ZodType | undefined;

  constructor(
    readonly name: AiProvider,
    private readonly opts: AccountAdapterOptions,
  ) {
    this.settingsSchema = name === 'openrouter' ? OpenrouterSettings : undefined;
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    return (await this.test(cfg)).capabilities;
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const account = this.opts.account(cfg.id);
    const kind = kindOf(cfg, account);
    const identity = identityOf(kind, account);
    const caps: IntegrationCapability[] = [];
    const errors: string[] = [];
    if (account) {
      const usable = account.state !== 'invalid';
      caps.push(cap('runs', usable, account.state_reason));
      if (!usable) errors.push(`account ${account.state}${account.state_reason ? `: ${account.state_reason}` : ''}`);
      if (!account.secret) {
        const bad = Object.values(account.node_states).filter((s) => s.state === 'invalid').length;
        const good = account.nodes.length;
        caps.push(
          cap('device_login', good > 0, `logged in on ${good} node(s)${bad ? `, ${bad} need a new login` : ''}`),
        );
        if (good === 0) errors.push(`not logged in on any node: vibem account login ${account.name} --node <node>`);
      }
      if (account.provider_limits) caps.push(cap('limits', true));
    }
    let reachable = account !== undefined;
    let label: string | null = null;
    if (kind === 'api_key') {
      if (!cfg.auth.secret) {
        errors.push('no API key: set one with vibem integration set <name> --token -');
      } else {
        const models = await this.models(cfg.auth.secret);
        reachable = models.reachable;
        caps.push(cap('models', models.ok, models.detail));
        if (!models.ok) errors.push(models.detail ?? 'model list refused');
        if (models.refused && account?.secret) this.opts.refused?.(account.id, models.detail ?? 'API key refused');
        if (models.body !== undefined && this.name === 'openrouter') {
          const key = openrouterKey(models.body, new Date());
          if (key) {
            label = key.label;
            const left = key.credits.limit === null ? null : (key.credits.remaining ?? 0);
            const out = left !== null && left <= 0;
            caps.push(cap('limits', !out, creditsText(key.credits)));
            if (out) errors.push(`credits used up: ${creditsText(key.credits)}`);
            if (account) this.opts.credits?.(account.id, key.credits);
          }
        }
      }
    } else if (!account) {
      errors.push('a subscription is checked on a node: add it, then log in with vibem account login');
    }
    return {
      ok: errors.length === 0,
      reachable,
      version: null,
      identity: label ? `${identity} · ${label}` : identity,
      capabilities: caps,
      error: errors.join('; ') || null,
    };
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const account = this.opts.account(cfg.id);
    if (!account) return { ok: false, error: 'account not found' };
    if (account.state === 'invalid') {
      return { ok: false, revoked: true, error: account.state_reason ?? 'the provider refused the credential' };
    }
    return { ok: true };
  }

  /** GET the model list with the key: 401/403 = refused key; other failures = not reachable. */
  private async models(
    key: string,
  ): Promise<{ ok: boolean; reachable: boolean; detail: string | null; body?: unknown; refused?: boolean }> {
    const f = this.opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    const api = MODELS[this.name];
    try {
      const res = await f(api.url, {
        method: 'GET',
        headers: api.headers(key),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
      if (res.ok) {
        const body = this.name === 'openrouter' && res.json ? await res.json().catch(() => undefined) : undefined;
        return { ok: true, reachable: true, detail: null, ...(body !== undefined ? { body } : {}) };
      }
      // The Gemini API answers an invalid key with 400 API_KEY_INVALID.
      if (res.status === 401 || res.status === 403 || (this.name === 'gemini' && res.status === 400)) {
        return {
          ok: false,
          reachable: true,
          refused: true,
          detail: `the provider refused the API key (HTTP ${res.status})`,
        };
      }
      return { ok: false, reachable: true, detail: `model list answered HTTP ${res.status}` };
    } catch (err) {
      return {
        ok: false,
        reachable: false,
        detail: `provider not reachable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
