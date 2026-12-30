/**
 * GitHub App installation tokens for MCP servers inside run containers (task VM-1208, SPEC §17.44.6 "Exception").
 *
 * The integration keeps its personal access token for everything else; the App is extra setup on the same row:
 * settings `app_id` (and optionally `app_installation_id`), the App's private key (PEM) as the extra secret
 * `app_private_key` in the vault. A mint signs a 9-minute App JWT (RS256), finds the installation on the integration's
 * owner (`GET /orgs/:owner/installation`, then `/users/:owner/installation`) unless one is set, and asks
 * `POST /app/installations/:id/access_tokens` for a token limited to the run project's repos with contents, issues and
 * pull requests read (write with writes) plus metadata read. GitHub fixes its lifetime at one hour (the toggle's
 * lifetime is not used). The token lives only in this process's memory under a random ref, so the revoke
 * (`DELETE /installation/token`, authenticated as the token itself) works until the master restarts; after that the
 * token simply expires within the hour.
 *
 * The owner names the installation; the id found for it is only remembered (VM-2315). An App that is uninstalled and
 * installed again gets a new installation, so a 404 for a remembered id looks it up again and tries once more, Test
 * always looks it up, and a cached token GitHub refuses is dropped. An `app_installation_id` the owner set is kept.
 */
import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import type { IntegrationConfig, RunToken, RunTokenMinter, RunTokenRequest } from '@vibem/shared';
import { fetchFailure, type FetchLike } from './fetch.js';

/** The extra secret holding the App's private key. */
export const GITHUB_APP_KEY = 'app_private_key';
const UA = 'VibeMachine';

export interface GitHubAppOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
  /** The REST base of a config (api.github.com or `<url>/api/v3`). */
  apiBase: (url: string | null) => string;
}

function text(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Why an integration cannot mint App tokens (missing setup), from its settings, extra secret names and auth method;
 * null = it can. Auth method `app` (VM-1159) keeps the App's key as the integration's own secret.
 */
export function githubAppProblem(setup: {
  settings: Readonly<Record<string, unknown>>;
  extra: readonly string[];
  method?: string;
}): string | null {
  const missing = [
    ...(text(setup.settings.app_id) ? [] : ['setting app_id']),
    ...(text(setup.settings.owner) || text(setup.settings.app_installation_id) ? [] : ['setting owner']),
    ...(setup.method === 'app' || setup.extra.includes(GITHUB_APP_KEY)
      ? []
      : [`extra secret ${GITHUB_APP_KEY} (the App's private key)`]),
  ];
  return missing.length
    ? `per-run tokens on GitHub need a GitHub App on the integration (a personal token cannot mint them): missing ${missing.join(', ')}`
    : null;
}

/** The App's private key of a config: `extra.app_private_key`, else (auth method `app`) the secret itself. */
export function githubAppKey(cfg: Pick<IntegrationConfig, 'auth'>): string | null {
  return cfg.auth.extra[GITHUB_APP_KEY] ?? (cfg.auth.method === 'app' ? cfg.auth.secret : null);
}

/** An App installation as GitHub answers `GET /app/installations/:id`: whose and with which permissions. */
export interface GitHubInstallation {
  id: string;
  account: string | null;
  /** The account is a user, not an organisation (VM-3117). */
  personal: boolean;
  permissions: Record<string, string>;
  /** The events the App subscribes to (VM-1420; empty when GitHub does not say). */
  events?: string[];
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** A GitHub App JWT (RS256): issued a minute back for clock skew, valid 9 minutes (GitHub allows at most 10). */
export function appJwt(appId: string, pem: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error(`the GitHub App private key (${GITHUB_APP_KEY}) is not a PEM private key`);
  }
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key);
  return `${head}.${body}.${b64url(sig)}`;
}

/** The App's own credentials were refused (wrong id or key): health reports the integration as revoked. */
export class AppAuthError extends Error {
  override readonly name = 'AppAuthError';
}

export class GitHubAppTokens implements RunTokenMinter {
  /** Minted tokens by ref (memory only, never stored). */
  private readonly live = new Map<string, { token: string; base: string }>();

  constructor(private readonly opts: GitHubAppOptions) {}

  /** Installation tokens of `app` integrations by App, installation and key (memory only; VM-1159). */
  private readonly cached = new Map<string, { token: string; expires: number; installation: string }>();
  /** Installation ids found by owner lookup, by App and owner. */
  private readonly installations = new Map<string, string>();

  unavailable(setup: {
    settings: Readonly<Record<string, unknown>>;
    extra: readonly string[];
    method?: string;
  }): string | null {
    return githubAppProblem(setup);
  }

  private problemOf(cfg: IntegrationConfig): string | null {
    return githubAppProblem({ settings: cfg.settings, extra: Object.keys(cfg.auth.extra), method: cfg.auth.method });
  }

  private jwt(cfg: IntegrationConfig): string {
    return appJwt(text(cfg.settings.app_id)!, githubAppKey(cfg) ?? '', this.now());
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * The installation id: `app_installation_id`, else looked up on the owner and remembered per App and owner. `gone` is
   * a remembered id GitHub no longer knows, `fresh` always looks it up; when the id changed, the tokens of the old
   * installation are forgotten.
   */
  private async installationId(
    base: string,
    jwt: string,
    cfg: IntegrationConfig,
    opts: { gone?: string; fresh?: boolean } = {},
  ): Promise<string> {
    const set = text(cfg.settings.app_installation_id);
    if (set) return set;
    const key = `${base} ${text(cfg.settings.app_id)} ${text(cfg.settings.owner)}`;
    const known = this.installations.get(key);
    // Another call may have replaced the id that is gone already.
    if (known && !opts.fresh && known !== opts.gone) return known;
    const id = await this.installation(base, jwt, cfg);
    this.installations.set(key, id);
    if (known && known !== id) {
      for (const [k, t] of this.cached) if (t.installation === known) this.cached.delete(k);
    }
    return id;
  }

  /** Asks for a token of the config's installation; a remembered installation GitHub answers 404 for is looked up again. */
  private async accessToken(base: string, cfg: IntegrationConfig, body?: unknown) {
    const jwt = this.jwt(cfg);
    const ask = (id: string) =>
      this.call(base, 'POST', `/app/installations/${encodeURIComponent(id)}/access_tokens`, jwt, body);
    let installation = await this.installationId(base, jwt, cfg);
    let res = await ask(installation);
    if (res.status === 404) {
      const current = await this.installationId(base, jwt, cfg, { gone: installation });
      if (current !== installation) {
        installation = current;
        res = await ask(installation);
      }
    }
    return { installation, res };
  }

  /**
   * GitHub refused this installation token (401: the App was uninstalled, or the token revoked): it is not reused.
   * True when it was a cached one, so a new token may work.
   */
  forgetToken(token: string): boolean {
    for (const [k, t] of this.cached) if (t.token === token) return this.cached.delete(k);
    return false;
  }

  /**
   * The installation as GitHub describes it (VM-1159: Test, capabilities): its account and permissions, asked with the
   * App's JWT. Throws with GitHub's answer (401 = the App id or key is wrong).
   */
  async describe(cfg: IntegrationConfig): Promise<GitHubInstallation & { app: string | null }> {
    const problem = this.problemOf(cfg);
    if (problem) throw new Error(problem.replace(/^per-run tokens on GitHub need/, 'GitHub App auth needs'));
    const base = this.opts.apiBase(cfg.url);
    const jwt = this.jwt(cfg);
    const app = await this.call(base, 'GET', '/app', jwt);
    if (app.status === 401) throw new AppAuthError('GitHub rejected the App JWT (401): wrong app_id or private key');
    if (app.status !== 200) {
      throw new Error(`GitHub answered ${app.status} for /app${app.message ? `: ${app.message}` : ''}`);
    }
    const id = await this.installationId(base, jwt, cfg, { fresh: true });
    const res = await this.call(base, 'GET', `/app/installations/${encodeURIComponent(id)}`, jwt);
    if (res.status === 404) throw new Error(`the GitHub App has no installation ${id}`);
    if (res.status !== 200) {
      throw new Error(`GitHub answered ${res.status} for the installation${res.message ? `: ${res.message}` : ''}`);
    }
    const body = res.body as
      | { account?: { login?: unknown; type?: unknown }; permissions?: Record<string, unknown>; events?: unknown }
      | undefined;
    const permissions: Record<string, string> = {};
    for (const [k, v] of Object.entries(body?.permissions ?? {})) if (typeof v === 'string') permissions[k] = v;
    const slug = (app.body as { slug?: unknown } | undefined)?.slug;
    return {
      id,
      account: typeof body?.account?.login === 'string' ? body.account.login : null,
      personal: body?.account?.type === 'User',
      permissions,
      events: Array.isArray(body?.events) ? body.events.filter((e): e is string => typeof e === 'string') : [],
      app: typeof slug === 'string' ? slug : null,
    };
  }

  /**
   * A token for everything the installation may do (VM-1159: the git facet of an `app` integration), cached until five
   * minutes before GitHub's expiry (one hour).
   */
  async installationToken(cfg: IntegrationConfig): Promise<string> {
    const problem = this.problemOf(cfg);
    if (problem) throw new Error(problem.replace(/^per-run tokens on GitHub need/, 'GitHub App auth needs'));
    const base = this.opts.apiBase(cfg.url);
    const keyHash = createHash('sha256')
      .update(githubAppKey(cfg) ?? '')
      .digest('hex')
      .slice(0, 16);
    const cacheKey = `${base} ${text(cfg.settings.app_id)} ${text(cfg.settings.app_installation_id) ?? text(cfg.settings.owner)} ${keyHash}`;
    const hit = this.cached.get(cacheKey);
    if (hit && hit.expires - 5 * 60_000 > this.now()) return hit.token;
    const { installation, res } = await this.accessToken(base, cfg);
    const body = res.body as { token?: string; expires_at?: string } | undefined;
    if (res.status === 401) throw new AppAuthError('GitHub rejected the App JWT (401): wrong app_id or private key');
    if (res.status !== 201 || !body?.token) {
      throw new Error(`GitHub refused an installation token (${res.status}${res.message ? `: ${res.message}` : ''})`);
    }
    const expires = body.expires_at ? Date.parse(body.expires_at) : this.now() + 3_600_000;
    this.cached.set(cacheKey, {
      token: body.token,
      expires: Number.isFinite(expires) ? expires : this.now() + 3_600_000,
      installation,
    });
    return body.token;
  }

  async mint(cfg: IntegrationConfig, req: RunTokenRequest): Promise<RunToken> {
    const problem = this.problemOf(cfg);
    if (problem) throw new Error(problem);
    if (req.repos.length === 0)
      throw new Error('the run has no repo on this GitHub integration: nothing to scope a token to');
    const base = this.opts.apiBase(cfg.url);
    const level = req.write ? 'write' : 'read';
    const { installation, res } = await this.accessToken(base, cfg, {
      repositories: req.repos,
      permissions: { contents: level, issues: level, pull_requests: level, metadata: 'read' },
    });
    const body = res.body as { token?: string; expires_at?: string } | undefined;
    if (res.status !== 201 || !body?.token) {
      throw new Error(`GitHub refused an installation token (${res.status}${res.message ? `: ${res.message}` : ''})`);
    }
    const ref = `gh-app-${installation}-${randomBytes(9).toString('base64url')}`;
    this.live.set(ref, { token: body.token, base });
    return { token: body.token, ref, expires_at: body.expires_at ?? null };
  }

  async revoke(_cfg: IntegrationConfig, ref: string): Promise<void> {
    const t = this.live.get(ref);
    // Unknown here (a master restart): GitHub expires it within the hour; nothing else can revoke it.
    if (!t) return;
    const res = await this.call(t.base, 'DELETE', '/installation/token', t.token);
    // 401: expired or revoked already.
    if (res.status !== 204 && res.status !== 401) {
      throw new Error(
        `GitHub did not revoke the installation token (${res.status}${res.message ? `: ${res.message}` : ''})`,
      );
    }
    this.live.delete(ref);
  }

  /** The App's installation on the integration's owner: an organisation first, then a user. */
  private async installation(base: string, jwt: string, cfg: IntegrationConfig): Promise<string> {
    const owner = encodeURIComponent(text(cfg.settings.owner)!);
    for (const path of [`/orgs/${owner}/installation`, `/users/${owner}/installation`]) {
      const res = await this.call(base, 'GET', path, jwt);
      const id = (res.body as { id?: number } | undefined)?.id;
      if (res.status === 200 && id) return String(id);
      if (res.status !== 404) {
        throw new Error(
          `GitHub App installation lookup failed (${res.status}${res.message ? `: ${res.message}` : ''})`,
        );
      }
    }
    throw new Error(`the GitHub App is not installed on ${text(cfg.settings.owner)}`);
  }

  private async call(
    base: string,
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ): Promise<{ status: number; message: string; body: unknown }> {
    const timeoutMs = this.opts.timeoutMs ?? 10_000;
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${base}${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': UA,
          authorization: `Bearer ${bearer}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new Error(`GitHub unreachable (${method} ${path}: ${fetchFailure(err, timeoutMs)})`, { cause: err });
    }
    const raw = await res.text();
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    const message =
      parsed && typeof parsed === 'object' && 'message' in parsed && typeof parsed.message === 'string'
        ? parsed.message.slice(0, 200)
        : '';
    return { status: res.status, message, body: parsed };
  }
}
