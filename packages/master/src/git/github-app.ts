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
 */
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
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

/** Why an integration cannot mint App tokens (missing setup), from its settings and extra secret names; null = it can. */
export function githubAppProblem(setup: {
  settings: Readonly<Record<string, unknown>>;
  extra: readonly string[];
}): string | null {
  const missing = [
    ...(text(setup.settings.app_id) ? [] : ['setting app_id']),
    ...(text(setup.settings.owner) || text(setup.settings.app_installation_id) ? [] : ['setting owner']),
    ...(setup.extra.includes(GITHUB_APP_KEY) ? [] : [`extra secret ${GITHUB_APP_KEY} (the App's private key)`]),
  ];
  return missing.length
    ? `per-run tokens on GitHub need a GitHub App on the integration (a personal token cannot mint them): missing ${missing.join(', ')}`
    : null;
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

export class GitHubAppTokens implements RunTokenMinter {
  /** Minted tokens by ref (memory only, never stored). */
  private readonly live = new Map<string, { token: string; base: string }>();

  constructor(private readonly opts: GitHubAppOptions) {}

  unavailable(setup: { settings: Readonly<Record<string, unknown>>; extra: readonly string[] }): string | null {
    return githubAppProblem(setup);
  }

  async mint(cfg: IntegrationConfig, req: RunTokenRequest): Promise<RunToken> {
    const problem = githubAppProblem({ settings: cfg.settings, extra: Object.keys(cfg.auth.extra) });
    if (problem) throw new Error(problem);
    if (req.repos.length === 0)
      throw new Error('the run has no repo on this GitHub integration: nothing to scope a token to');
    const base = this.opts.apiBase(cfg.url);
    const jwt = appJwt(text(cfg.settings.app_id)!, cfg.auth.extra[GITHUB_APP_KEY] ?? '', (this.opts.now ?? Date.now)());
    const installation = text(cfg.settings.app_installation_id) ?? (await this.installation(base, jwt, cfg));
    const level = req.write ? 'write' : 'read';
    const res = await this.call(
      base,
      'POST',
      `/app/installations/${encodeURIComponent(installation)}/access_tokens`,
      jwt,
      {
        repositories: req.repos,
        permissions: { contents: level, issues: level, pull_requests: level, metadata: 'read' },
      },
    );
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
