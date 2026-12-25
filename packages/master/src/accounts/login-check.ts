/**
 * Login checks (VM-2208): an expired or revoked subscription login (a Claude setup token, a Claude or Codex login on a
 * node) used to show only when the first run that picked it failed to authenticate. A periodic pass of the master
 * proves each login with calls that spend no limits:
 *
 * - a vault API key: the provider's model list (as on save, VM-2189);
 * - a vault Claude setup token: the OAuth usage endpoint with the token (no model call);
 * - a node login: `account.auth_check` on each node that holds it — the node reads the login's credential file and asks
 *   the provider's usage endpoint while the access token is valid; it never refreshes a token.
 *
 * Only an unambiguous refusal (HTTP 401; not one that names a missing scope, VM-2289) turns the account (or its login on that node) invalid with its re-login item;
 * every other answer leaves it as it is. Logins a session or a check proved within the last half interval are skipped.
 */
import type { Account, AccountAuthCheckResult, AccountLoginCheckResult } from '@vibem/shared';
import { HttpError } from '../errors.js';
import { checkApiKey, type FetchLike } from '../integrations/ai-accounts.js';
import type { NodeService } from '../nodes/service.js';
import type { AccountService } from './service.js';

/** The pass runs this often; a login proven within half of it is skipped. */
export const LOGIN_CHECK_INTERVAL_MS = 6 * 3_600_000;
/** The first pass after the master starts (nodes reconnect first). */
export const LOGIN_CHECK_FIRST_MS = 10 * 60_000;

export const SETUP_TOKEN_CHECK_URL = 'https://api.anthropic.com/api/oauth/usage';

export interface LoginCheckOutcome {
  /** null = the vault credential (checked by the master). */
  node_id: string | null;
  node_name: string | null;
  status: AccountAuthCheckResult['status'];
  reason: string | null;
}

export interface AccountLoginChecksOptions {
  accounts: Pick<AccountService, 'list' | 'load' | 'credentialEnv' | 'recordLoginCheck'>;
  nodes: Pick<NodeService, 'canCheckAccountAuth' | 'accountAuthCheck'> & {
    name?: (nodeId: string) => string | undefined;
  };
  fetch?: FetchLike;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** A short, token-free excerpt of an Anthropic error body (`{error: {type, message}}`). */
function anthropicError(body: unknown): { type: string; message: string } {
  const e = (body as { error?: { type?: unknown; message?: unknown } } | null)?.error;
  return {
    type: typeof e?.type === 'string' ? e.type : '',
    message: typeof e?.message === 'string' ? e.message.replace(/\s+/g, ' ').slice(0, 300) : '',
  };
}

/**
 * A Claude setup token (`claude setup-token`, an OAuth token with the inference scope) against the OAuth usage
 * endpoint: 2xx → ok; 403 `permission_error` → ok as well (the token authenticated; a setup token lacks the profile
 * scope the endpoint wants); 401 `authentication_error` → refused (expired or revoked); anything else → unchecked.
 */
export async function checkSetupToken(
  token: string,
  opts: { fetch?: FetchLike | undefined; timeoutMs?: number } = {},
): Promise<AccountAuthCheckResult> {
  const f = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await f(SETUP_TOKEN_CHECK_URL, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch (err) {
    return {
      status: 'unchecked',
      reason: `provider not reachable: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`,
    };
  }
  if (res.ok) return { status: 'ok' };
  const err = anthropicError(await res.json?.().catch(() => null));
  const detail = err.message ? `: ${err.message}` : '';
  if (res.status === 401 && err.type === 'authentication_error') {
    return { status: 'refused', reason: `the provider refused the setup token (HTTP 401${detail})` };
  }
  if (res.status === 403 && err.type === 'permission_error') return { status: 'ok' };
  return { status: 'unchecked', reason: `the usage endpoint answered HTTP ${res.status}${detail}` };
}

export class AccountLoginChecks {
  /** Accounts with a check in flight (one at a time per account). */
  private readonly busy = new Set<string>();
  private passing = false;
  constructor(private readonly opts: AccountLoginChecksOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** The periodic pass: every enabled Claude/Codex account whose logins nothing proved lately. */
  async pass(): Promise<number> {
    if (this.passing) return 0;
    this.passing = true;
    let checked = 0;
    try {
      for (const account of this.opts.accounts.list()) {
        if (account.provider !== 'claude' && account.provider !== 'codex') continue;
        if (account.enabled === false || account.state === 'invalid' || this.busy.has(account.id)) continue;
        checked += (await this.run(account, true)).length;
      }
    } finally {
      this.passing = false;
    }
    return checked;
  }

  /**
   * The owner's "Check login" (VM-2209): every login of the account now, also those proven lately; 409 (reason `busy`) while a
   * check of it (or the periodic pass on it) runs. Invalid logins stay as they are until the owner logs in again.
   */
  async checkNow(idOrName: string): Promise<AccountLoginCheckResult> {
    const account = this.opts.accounts.load(idOrName);
    if (account.provider !== 'claude' && account.provider !== 'codex') {
      throw HttpError.badRequest(`account ${account.name} is not a Claude or Codex account: no login to check`);
    }
    if (this.busy.has(account.id)) {
      throw HttpError.conflict(`a login check of account ${account.name} is running; try again in a moment`, {
        reason: 'busy',
      });
    }
    const checks = await this.run(account, false);
    return { account: this.opts.accounts.load(account.id), checks };
  }

  private recent(at: string | null | undefined): boolean {
    return !!at && this.now() - Date.parse(at) < LOGIN_CHECK_INTERVAL_MS / 2;
  }

  /** Checks the account's logins; `skipRecent` skips those proven within half an interval. */
  async run(account: Account, skipRecent = true): Promise<LoginCheckOutcome[]> {
    this.busy.add(account.id);
    const out: LoginCheckOutcome[] = [];
    try {
      if (account.secret && account.state !== 'invalid' && !(skipRecent && this.recent(account.checked_at))) {
        const r = await this.vault(account);
        if (r) {
          this.record(account, null, r);
          out.push({ node_id: null, node_name: null, status: r.status, reason: r.reason ?? null });
        }
      }
      for (const nodeId of account.nodes) {
        const state = account.node_states[nodeId];
        if (state?.state === 'invalid' || (skipRecent && this.recent(state?.last_ok_at))) continue;
        const name = this.opts.nodes.name?.(nodeId) ?? nodeId;
        if (!this.opts.nodes.canCheckAccountAuth(nodeId)) continue; // not connected, or a node from before VM-2208
        let r: AccountAuthCheckResult;
        try {
          r = await this.opts.nodes.accountAuthCheck(nodeId, {
            id: account.id,
            name: account.name,
            provider: account.provider as 'claude' | 'codex',
          });
        } catch (err) {
          r = { status: 'unchecked', reason: err instanceof Error ? err.message.slice(0, 300) : String(err) };
        }
        this.record(account, nodeId, r);
        out.push({ node_id: nodeId, node_name: name, status: r.status, reason: r.reason ?? null });
      }
    } finally {
      this.busy.delete(account.id);
    }
    return out;
  }

  /** The account's vault credential; undefined for a node login or a missing vault secret (the doctor names that). */
  private credential(account: Account): string | undefined {
    try {
      return Object.values(this.opts.accounts.credentialEnv(account))[0];
    } catch {
      return undefined;
    }
  }

  /** The stored vault credential's check, or null when the master has nothing to check it with. */
  private async vault(account: Account): Promise<AccountAuthCheckResult | null> {
    const credential = this.credential(account);
    if (!credential) return null;
    const r = await this.checkCredential(account, credential);
    if (!r) return null;
    // Replaced while the provider answered (VM-2249): the answer says nothing about the credential stored now.
    let now: string | undefined;
    try {
      now = this.credential(this.opts.accounts.load(account.id));
    } catch {
      return null; // the account was deleted meanwhile
    }
    return now === credential ? r : { status: 'unchecked', reason: 'the credential was replaced during the check' };
  }

  private async checkCredential(account: Account, credential: string): Promise<AccountAuthCheckResult | null> {
    if (account.kind === 'api_key') {
      const r = await checkApiKey(account.provider as 'claude' | 'codex', credential, { fetch: this.opts.fetch });
      if (r.ok) return { status: 'ok' };
      if (r.unclear) return { status: 'unchecked', reason: `${r.detail}: it may only lack the right to list models` };
      return { status: r.refused ? 'refused' : 'unchecked', reason: r.detail ?? 'the key was not accepted' };
    }
    if (account.provider !== 'claude') return null;
    return checkSetupToken(credential, { fetch: this.opts.fetch });
  }

  private record(account: Account, nodeId: string | null, r: AccountAuthCheckResult): void {
    if (r.status !== 'ok') {
      this.opts.log?.(`login check of account ${account.name}${nodeId ? ` on node ${nodeId}` : ''}: ${r.status}`, {
        account_id: account.id,
        node_id: nodeId,
        reason: r.reason ?? null,
      });
    }
    this.opts.accounts.recordLoginCheck(account.id, nodeId, r);
  }
}
