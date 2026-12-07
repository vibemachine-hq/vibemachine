/**
 * Bitbucket Cloud on the integration core (SPEC §17.44.3, task VM-1160 of VM-832): the `bitbucket` integration
 * adapter. Setting `owner` = the workspace slug (required). Auth `basic` = the account's user name (or the e-mail of an
 * Atlassian API token) + the API token or app password; auth `token` = a workspace, project or repository access token
 * (Bearer). Its git facet is the {@link BitbucketProvider}.
 *
 * `detect` changes nothing. With a user credential `/user` names the account; an access token has no account (its
 * `/user` is refused), so the workspace answers instead. When Bitbucket names the credential's scopes
 * (`X-OAuth-Scopes`, access tokens and OAuth; both the classic `repository:write` and the API-token
 * `write:repository:bitbucket` spellings) the capabilities follow from them; otherwise they are reported available
 * with a note that Bitbucket checks them on use. Branch restrictions need `repository:admin`, server-side merges
 * (through a pull request, VM-1161) `repository:write` and `pullrequest:write`. Webhooks (VM-1162) are not supported
 * by the provider yet; per-run tokens and machine accounts never.
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationConfig,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationTestOutcome,
} from '@vibem/shared';
import { BITBUCKET_API, BitbucketProvider } from './bitbucket.js';
import { fetchFailure, type FetchLike } from './fetch.js';
import type { GitProvider } from './provider.js';

const TIMEOUT_MS = 10_000;

type Answer = { status: number; body: unknown; scopes: string | null } | { error: string };

export interface BitbucketAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** Scope families: the classic name and the API-token name of the same right. */
const SCOPE = {
  read: ['repository', 'read:repository:bitbucket'],
  write: ['repository:write', 'write:repository:bitbucket'],
  admin: ['repository:admin', 'admin:repository:bitbucket'],
  delete: ['repository:delete', 'delete:repository:bitbucket'],
  pr: ['pullrequest:write', 'write:pullrequest:bitbucket'],
} as const;

export class BitbucketIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'bitbucket';
  readonly kinds: readonly IntegrationKind[] = ['git'];
  readonly authMethods = ['basic', 'token'] as const;
  readonly capabilities = { dryRun: true };
  /** Bitbucket Cloud has one address. */
  readonly needsUrl = false;
  readonly facets = {
    git: (cfg: IntegrationConfig): GitProvider =>
      new BitbucketProvider({
        workspace: workspaceOf(cfg) ?? '',
        ...(cfg.auth.method === 'basic' && cfg.auth.username ? { username: cfg.auth.username } : {}),
        token: () => cfg.auth.secret ?? undefined,
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
        ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
      }),
  };

  constructor(private readonly opts: BitbucketAdapterOptions = {}) {}

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private async call(cfg: IntegrationConfig, path: string): Promise<Answer> {
    const secret = cfg.auth.secret ?? '';
    const authorization =
      cfg.auth.method === 'basic'
        ? `Basic ${Buffer.from(`${cfg.auth.username ?? ''}:${secret}`).toString('base64')}`
        : `Bearer ${secret}`;
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${BITBUCKET_API}${path}`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization, 'user-agent': 'VibeMachine' },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      return { error: `Bitbucket unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    return { status: res.status, body, scopes: res.headers.get('x-oauth-scopes') };
  }

  /**
   * Who the credential is and its scopes (null = not named). A user credential: `/user`; an access token: the
   * workspace (it has no account). `revoked` when Bitbucket rejects the credential.
   */
  private async whoami(
    cfg: IntegrationConfig,
  ): Promise<{ identity: string; scopes: string[] | null } | { error: string; reachable: boolean; revoked: boolean }> {
    if (!cfg.auth.secret) return { error: 'no Bitbucket token set', reachable: true, revoked: false };
    if (cfg.auth.method === 'basic' && !cfg.auth.username) {
      return { error: 'Bitbucket basic auth needs the user name', reachable: true, revoked: false };
    }
    const ws = workspaceOf(cfg);
    if (!ws) return { error: 'Bitbucket needs the workspace (setting owner)', reachable: true, revoked: false };
    const rejected = { error: 'Bitbucket rejected the credential (401): revoked, expired or wrong', reachable: true };
    let identity: string;
    let scopes: string | null = null;
    if (cfg.auth.method === 'basic') {
      const me = await this.call(cfg, '/user');
      if ('error' in me) return { error: me.error, reachable: false, revoked: false };
      if (me.status === 401) return { ...rejected, revoked: true };
      const b = me.body as { username?: unknown; display_name?: unknown } | undefined;
      if (me.status !== 200 || (typeof b?.username !== 'string' && typeof b?.display_name !== 'string')) {
        return { error: `Bitbucket answered ${me.status} for /user`, reachable: true, revoked: false };
      }
      identity = String(b.username ?? b.display_name);
      scopes = me.scopes;
    } else {
      identity = `access token (${ws})`;
    }
    const w = await this.call(cfg, `/workspaces/${encodeURIComponent(ws)}`);
    if ('error' in w) return { error: w.error, reachable: false, revoked: false };
    if (w.status === 401) return { ...rejected, revoked: true };
    if (w.status === 404 || w.status === 403) {
      return {
        error: `Bitbucket workspace "${ws}" does not exist or this credential cannot see it (${w.status})`,
        reachable: true,
        revoked: false,
      };
    }
    if (w.status !== 200)
      return { error: `Bitbucket answered ${w.status} for the workspace`, reachable: true, revoked: false };
    scopes ??= w.scopes;
    return {
      identity,
      scopes:
        scopes === null
          ? null
          : scopes
              .split(/[\s,]+/)
              .map((s) => s.trim())
              .filter(Boolean),
    };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const me = await this.whoami(cfg);
    if ('error' in me) throw new Error(me.error);
    return this.capabilitiesOf(me.scopes);
  }

  private capabilitiesOf(scopes: string[] | null): IntegrationCapability[] {
    const unnamed = 'Bitbucket does not name this credential’s scopes: checked on use';
    // Higher rights include lower ones (admin ⊃ write ⊃ read).
    const has = (family: readonly string[]) => scopes !== null && family.some((s) => scopes.includes(s));
    const level = {
      read: has(SCOPE.read) || has(SCOPE.write) || has(SCOPE.admin),
      write: has(SCOPE.write) || has(SCOPE.admin),
      admin: has(SCOPE.admin),
      delete: has(SCOPE.delete),
      pr: has(SCOPE.pr),
    };
    const need = (name: string, ok: boolean, missing: string): IntegrationCapability =>
      scopes === null
        ? { name, ok: true, missing_scopes: [], detail: unnamed }
        : ok
          ? { name, ok: true, missing_scopes: [], detail: null }
          : { name, ok: false, missing_scopes: [missing], detail: null };
    const never = (name: string, detail: string): IntegrationCapability => ({
      name,
      ok: false,
      missing_scopes: [],
      detail,
    });
    return [
      need('repos.read', level.read, 'repository'),
      need('repos.create', level.admin, 'repository:admin'),
      need('repos.delete', level.delete, 'repository:delete'),
      need('push', level.write, 'repository:write'),
      never('scoped_tokens', 'Bitbucket mints no per-run tokens here: nodes clone and push with this credential'),
      need('branch_protection', level.admin, 'repository:admin'),
      need('merge', level.write && level.pr, level.write ? 'pullrequest:write' : 'repository:write'),
      need('pull_requests', level.pr, 'pullrequest:write'),
      never('webhooks', 'webhooks are not supported for Bitbucket yet: pull requests are polled'),
      never('push_events', 'webhooks are not supported for Bitbucket yet'),
      need('deploy_keys', level.admin, 'repository:admin'),
      never('machine_account', 'Bitbucket has no machine accounts here'),
    ];
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, reachable: me.reachable, capabilities: [], error: me.error };
    return {
      ok: true,
      reachable: true,
      version: null,
      identity: me.identity,
      capabilities: this.capabilitiesOf(me.scopes),
      error: null,
    };
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const me = await this.whoami(cfg);
    if ('error' in me) return { ok: false, error: me.error, revoked: me.revoked };
    return { ok: true, error: null };
  }
}

function workspaceOf(cfg: IntegrationConfig): string | undefined {
  const o = cfg.settings.owner;
  return typeof o === 'string' && o.trim() ? o.trim() : undefined;
}
