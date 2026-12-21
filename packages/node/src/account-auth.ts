/**
 * Login check of a node login (VM-2208, `account.auth_check`): proves that the provider still accepts an account's
 * login on this node without a model call, so an expired or revoked login shows before a run instead of failing one.
 *
 * The credential file is read under the login's single-writer lock (a session holding it is busy → `unchecked`: the
 * session itself proves or refuses the login). While the file's access token has not expired, one GET of the
 * provider's usage endpoint (free: no tokens, no limits) tells: 2xx → `ok`, 401 → `refused`, anything else →
 * `unchecked`. The token is never refreshed here — a refresh rotates the refresh token and a lost write would burn the
 * login — so an expired access token is `unchecked` (the CLI renews it at the next session). No token leaves the
 * function, and only status codes and the provider's error text are reported.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AccountAuthCheckResult } from '@vibem/shared';
import { loginKey } from './account-probe.js';
import type { ConformanceTool } from './conformance.js';
import { AccountBusyError, type AccountLocks, type NodeDataDir } from './data-dir.js';
import { CREDENTIAL_FILES } from './metrics.js';

export interface AccountAuthInput {
  account: { id: string; name: string };
  provider: ConformanceTool;
}

export type AuthFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; text: () => Promise<string> }>;

export interface AccountAuthOptions {
  dataDir: Pick<NodeDataDir, 'accountDir'>;
  locks: Pick<AccountLocks, 'acquire'>;
  fetch?: AuthFetch;
  now?: () => number;
  timeoutMs?: number;
}

/** The free endpoints that answer with the login's usage (what `/usage` / `/status` of the CLIs show). */
export const USAGE_ENDPOINTS = {
  claude: 'https://api.anthropic.com/api/oauth/usage',
  codex: 'https://chatgpt.com/backend-api/wham/usage',
} as const;

/** An access token closer than this to its expiry counts as expired (the call would race it). */
const EXPIRY_MARGIN_MS = 120_000;

/** Error with a lower-case code the node channel passes on (`no_login`). */
function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

interface LoginToken {
  access: string;
  /** Epoch ms; null = unknown. */
  expiresAt: number | null;
  headers: Record<string, string>;
}

/** The access token of a credential file, or a reason why there is none to check. */
export function tokenOfLogin(provider: ConformanceTool, text: string): LoginToken | { missing: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { missing: 'the credential file is not valid JSON' };
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (provider === 'claude') {
    const o = (doc as { claudeAiOauth?: Record<string, unknown> }).claudeAiOauth;
    const access = str(o?.accessToken);
    if (!access) return { missing: 'the credential file holds no OAuth token' };
    const exp = typeof o?.expiresAt === 'number' && Number.isFinite(o.expiresAt) ? o.expiresAt : null;
    return {
      access,
      expiresAt: exp,
      headers: { authorization: `Bearer ${access}`, 'anthropic-beta': 'oauth-2025-04-20' },
    };
  }
  const tokens = (doc as { tokens?: Record<string, unknown> | null }).tokens;
  const access = str(tokens?.access_token);
  if (!access) return { missing: 'the credential file holds no ChatGPT login (an API key login is not checked here)' };
  const account = str(tokens?.account_id);
  return {
    access,
    expiresAt: jwtExpiry(access),
    headers: {
      authorization: `Bearer ${access}`,
      'user-agent': 'codex_cli_rs',
      ...(account ? { 'chatgpt-account-id': account } : {}),
    },
  };
}

/** `exp` of a JWT in epoch ms, or null. */
function jwtExpiry(token: string): number | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const exp = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** A short, token-free excerpt of the provider's error body. */
function errorText(body: string): string {
  try {
    const doc = JSON.parse(body) as { error?: { message?: unknown } | string; detail?: unknown };
    const msg =
      typeof doc.error === 'object' && typeof doc.error?.message === 'string'
        ? doc.error.message
        : typeof doc.error === 'string'
          ? doc.error
          : typeof doc.detail === 'string'
            ? doc.detail
            : '';
    return msg.replace(/\s+/g, ' ').slice(0, 300);
  } catch {
    return '';
  }
}

export async function checkAccountLogin(
  input: AccountAuthInput,
  opts: AccountAuthOptions,
): Promise<AccountAuthCheckResult> {
  const { account, provider } = input;
  const key = await loginKey(opts.dataDir, account, provider);
  if (!key) throw coded('no_login', `account ${account.name} has no ${provider} login on this node`);
  let lease;
  try {
    lease = await opts.locks.acquire(key, `auth-check-${account.id.toLowerCase()}`, { timeoutMs: 0 });
  } catch (err) {
    if (err instanceof AccountBusyError) {
      return { status: 'unchecked', reason: 'the login is in use by a session (the session proves it)' };
    }
    throw err;
  }
  try {
    const dir = join(opts.dataDir.accountDir(key), provider);
    let text: string | null = null;
    for (const f of CREDENTIAL_FILES[provider] ?? []) {
      text = await readFile(join(dir, f), 'utf8').catch(() => null);
      if (text !== null) break;
    }
    if (text === null) return { status: 'refused', reason: 'the login has no credential file on this node' };
    const token = tokenOfLogin(provider, text);
    if ('missing' in token) {
      // An API key in Codex's auth.json is a valid login of another kind: nothing to prove here.
      return provider === 'codex' && /API key/.test(token.missing)
        ? { status: 'unchecked', reason: token.missing }
        : { status: 'refused', reason: token.missing };
    }
    const now = (opts.now ?? Date.now)();
    if (token.expiresAt !== null && token.expiresAt - EXPIRY_MARGIN_MS <= now) {
      return {
        status: 'unchecked',
        reason: 'the access token has expired; the CLI renews it at the next session (a check never refreshes it)',
      };
    }
    const f = opts.fetch ?? (globalThis.fetch as unknown as AuthFetch);
    let res: Awaited<ReturnType<AuthFetch>>;
    try {
      res = await f(USAGE_ENDPOINTS[provider], {
        method: 'GET',
        headers: { accept: 'application/json', ...token.headers },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (err) {
      return {
        status: 'unchecked',
        reason: `provider not reachable: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`,
      };
    }
    if (res.status >= 200 && res.status < 300) return { status: 'ok' };
    const detail = errorText(await res.text().catch(() => ''));
    // An access token that has not expired yet but is refused: the login was revoked (logged out elsewhere, password
    // changed, subscription ended).
    if (res.status === 401) {
      return { status: 'refused', reason: `the provider refused the login (HTTP 401${detail ? `: ${detail}` : ''})` };
    }
    return {
      status: 'unchecked',
      reason: `the usage endpoint answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
    };
  } finally {
    await lease.release();
  }
}
