/**
 * Claude and Codex accounts as AI integrations (SPEC §17.44, task VM-824): the `claude` and `codex` integration
 * adapters.
 * The account (same id as its integration row, VM-819) stays what runs are placed on — selection, session env, state
 * from transcripts and re-login items are the account service's — so the adapter only reports on it:
 *
 * - `test`: the account's state, its node logins and, for an API key, the provider's model list (a free, authenticated
 *   call that spends no limits). A subscription is checked by the CLI on a node; the master has nothing to call.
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
import { accountUnchecked, type Account, type IntegrationCapability, type IntegrationKind } from '@vibem/shared';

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
  /**
   * The provider refused the account's API key on a Test (401/403, VM-1351): the account turns `invalid` like after a
   * refused run, so its integration health stays failing until a fresh key is stored.
   */
  refused?: (accountId: string, reason: string, key: string) => void;
  /** The provider accepted the account's API key on a Test (VM-2189): the account is checked (`checked_at`). */
  accepted?: (accountId: string, key: string) => void;
}

export type AiProvider = 'claude' | 'codex';

/** The provider's model list: cheapest authenticated call of each API. */
export const MODEL_LIST_API: Record<AiProvider, { url: string; headers: (key: string) => Record<string, string> }> = {
  claude: {
    url: 'https://api.anthropic.com/v1/models',
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  },
  codex: {
    url: 'https://api.openai.com/v1/models',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
  },
};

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
  constructor(
    readonly name: AiProvider,
    private readonly opts: AccountAdapterOptions,
  ) {}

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
    if (kind === 'api_key') {
      if (!cfg.auth.secret) {
        errors.push('no API key: set one with vibem integration set <name> --token -');
      } else {
        const models = await this.models(cfg.auth.secret);
        reachable = models.reachable;
        caps.push(cap('models', models.ok, models.detail));
        if (!models.ok) errors.push(models.detail ?? 'model list refused');
        if (models.refused && !models.unclear && account?.secret)
          this.opts.refused?.(account.id, models.detail ?? 'API key refused', cfg.auth.secret);
        if (models.ok && account?.secret) this.opts.accepted?.(account.id, cfg.auth.secret);
      }
    } else if (!account) {
      errors.push('a subscription is checked on a node: add it, then log in with vibem account login');
    }
    return {
      ok: errors.length === 0,
      reachable,
      version: null,
      identity,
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
    // Never checked and never used (VM-2189): not `ok` yet — a Test, a key check on save or a session proves it.
    if (accountUnchecked(account)) return { ok: true, unchecked: true };
    return { ok: true };
  }

  private models(key: string): Promise<ApiKeyCheck> {
    return checkApiKey(this.name, key, this.opts);
  }
}

/** What the provider's model list said about an API key (VM-1351, VM-2189). */
export interface ApiKeyCheck {
  ok: boolean;
  /** The provider answered (false: network error or timeout). */
  reachable: boolean;
  detail: string | null;
  /** 401/403: the provider refused the key, or its request for the model list ({@link ApiKeyCheck.unclear}). */
  refused?: boolean;
  /**
   * Refused, but maybe only for the model list (VM-2289): a 403, or a 401 that names a missing scope. A restricted key
   * like that still runs models, so a save or Test warns and an account that uses it stays as it is.
   */
  unclear?: boolean;
}

/**
 * GET the provider's model list with the key — the cheapest authenticated call, no tokens: 401/403 = refused key;
 * other failures = not reachable / not checked.
 */
export async function checkApiKey(
  provider: AiProvider,
  key: string,
  opts: { fetch?: FetchLike | undefined; timeoutMs?: number | undefined } = {},
): Promise<ApiKeyCheck> {
  const f = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const api = MODEL_LIST_API[provider];
  const url = provider === 'claude' ? `${api.url}?limit=1` : api.url;
  try {
    const res = await f(url, {
      method: 'GET',
      headers: api.headers(key),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (res.ok) return { ok: true, reachable: true, detail: null };
    if (res.status === 401 || res.status === 403) {
      // OpenAI: "Missing scopes: api.model.read", reported with a 403 and with a 401.
      const body = res.status === 401 ? await res.json?.().catch(() => null) : null;
      const unclear = res.status === 403 || /missing scopes?\b/i.test(JSON.stringify(body ?? ''));
      return {
        ok: false,
        reachable: true,
        refused: true,
        ...(unclear ? { unclear } : {}),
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
