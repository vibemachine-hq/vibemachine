/**
 * HashiCorp Vault as a secret backend (SPEC §17.44.4, task VM-852): the `vault` adapter of kind `secrets`. An external
 * secret ref `<integration>:<mount>/<path>#<key>` reads key `<key>` of the KV v2 secret `<path>` under `<mount>`
 * (`GET /v1/<mount>/data/<path>`, the latest version).
 *
 * Auth (credentials from the master's own vault): `token` (`auth.secret` = a Vault token) or `approle` (`auth.username`
 * = the role id, `auth.secret` = the secret id; `POST /v1/auth/<approle_mount>/login`). An AppRole login token is kept
 * in memory until 80 % of its lease and dropped on a 403, so a rotated secret id or a revoked token logs in again once.
 * Settings: `namespace` (Vault Enterprise / HCP, `X-Vault-Namespace`), `approle_mount` (default `approle`).
 *
 * Test: `/v1/sys/health` (reachable, initialized, unsealed, version), then the login and `auth/token/lookup-self`
 * (identity = the token's display name, its policies). Errors never carry a token, secret id or value.
 */
import { createHash } from 'node:crypto';
import {
  SecretBackendError,
  type IntegrationAdapter,
  type IntegrationCapability,
  type IntegrationConfig,
  type IntegrationHealthOutcome,
  type IntegrationKind,
  type IntegrationTestOutcome,
  type SecretBackend,
} from '@vibem/shared';
import { z } from 'zod';
import { fetchFailure, type FetchLike } from '../git/fetch.js';

const TIMEOUT_MS = 10_000;
const DEFAULT_APPROLE_MOUNT = 'approle';
/** A login token without a lease (root, periodic without TTL) is reused this long before logging in again. */
const NO_LEASE_REUSE_MS = 3_600_000;

export interface VaultAdapterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

type Answer = { status: number; body: Record<string, unknown> | undefined } | { error: string };

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Vault's own error list (`{"errors": ["…"]}`), shortened; never echoes request data (Vault does not either). */
function vaultErrors(body: Record<string, unknown> | undefined): string {
  const errors = Array.isArray(body?.errors) ? (body.errors as unknown[]).filter((e) => typeof e === 'string') : [];
  return errors.length ? `: ${(errors as string[]).join('; ').replace(/\s+/g, ' ').slice(0, 200)}` : '';
}

const SEGMENT = /^[A-Za-z0-9_.@=+-]+$/;
const NAMESPACE_HINT =
  'Only letters, digits, _, . and - are allowed, with / between the parts and none in front, such as admin/team';
const MOUNT_HINT = 'Only letters, digits and _ . @ = + - are allowed, without /';
const encodePath = (path: string) =>
  path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');

export class VaultIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'vault';
  readonly kinds: readonly IntegrationKind[] = ['secrets'];
  readonly authMethods = ['token', 'approle'] as const;
  readonly capabilities = { dryRun: true };
  readonly needsUrl = true;
  readonly settingsSchema = z
    .object({
      namespace: z
        .string(NAMESPACE_HINT)
        .regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\/?$/, NAMESPACE_HINT)
        .optional(),
      approle_mount: z.string(MOUNT_HINT).regex(SEGMENT, MOUNT_HINT).optional(),
    })
    .passthrough();
  readonly settingsFields = [
    {
      key: 'namespace',
      label: 'Namespace',
      help: 'Vault Enterprise or HCP namespace (X-Vault-Namespace); empty = the root namespace.',
      placeholder: 'admin/team',
    },
    {
      key: 'approle_mount',
      label: 'AppRole mount',
      help: 'Path the AppRole auth method is mounted at (auth approle only); empty = approle.',
      placeholder: DEFAULT_APPROLE_MOUNT,
    },
  ] as const;
  readonly facets = {
    secrets: (cfg: IntegrationConfig): SecretBackend => ({
      read: (ref) => this.read(cfg, ref),
    }),
  };
  /** AppRole login tokens by integration + credential fingerprint. */
  private readonly tokens = new Map<string, { token: string; until: number }>();

  constructor(private readonly opts: VaultAdapterOptions = {}) {}

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? TIMEOUT_MS;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private base(cfg: IntegrationConfig): string {
    return (cfg.url ?? '').replace(/\/+$/, '');
  }

  private async call(
    cfg: IntegrationConfig,
    path: string,
    init: { method?: string; token?: string | null; body?: object } = {},
  ): Promise<Answer> {
    const namespace = str(cfg.settings.namespace);
    try {
      const res = await (this.opts.fetch ?? fetch)(`${this.base(cfg)}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.token ? { 'x-vault-token': init.token } : {}),
          ...(namespace ? { 'x-vault-namespace': namespace } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      let body: Record<string, unknown> | undefined;
      try {
        const parsed: unknown = text ? JSON.parse(text) : undefined;
        body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
      } catch {
        body = undefined;
      }
      return { status: res.status, body };
    } catch (err) {
      return { error: `Vault at ${this.base(cfg)} is unreachable (${fetchFailure(err, this.timeoutMs)})` };
    }
  }

  /** Failure of an answer that is not a success: outage (5xx, sealed, rate limit) or the given client-side reason. */
  private failure(cfg: IntegrationConfig, what: string, a: Answer): SecretBackendError {
    if ('error' in a) return new SecretBackendError('unavailable', a.error);
    const detail = vaultErrors(a.body);
    if (a.status === 503)
      return new SecretBackendError('unavailable', `Vault at ${this.base(cfg)} is sealed or in standby (503)${detail}`);
    if (a.status >= 500 || a.status === 429) {
      return new SecretBackendError(
        'unavailable',
        `Vault at ${this.base(cfg)} answered ${a.status} for ${what}${detail}`,
      );
    }
    if (a.status === 401 || a.status === 403) {
      return new SecretBackendError('denied', `Vault refused ${what} (${a.status})${detail}`);
    }
    if (a.status === 404) return new SecretBackendError('not_found', `Vault has no ${what} (404)`);
    return new SecretBackendError('unavailable', `Vault answered ${a.status} for ${what}${detail}`);
  }

  private tokenKey(cfg: IntegrationConfig): string {
    const fp = createHash('sha256')
      .update(
        `${this.base(cfg)}\0${cfg.auth.username ?? ''}\0${cfg.auth.secret ?? ''}\0${str(cfg.settings.namespace) ?? ''}`,
      )
      .digest('hex')
      .slice(0, 32);
    return `${cfg.id}:${fp}`;
  }

  /** The token to call Vault with: the configured one, or an AppRole login (reused until 80 % of its lease). */
  private async token(cfg: IntegrationConfig, fresh = false): Promise<string> {
    const secret = cfg.auth.secret;
    if (!secret) throw new SecretBackendError('denied', `the Vault integration ${cfg.name} has no credential`);
    if (cfg.auth.method !== 'approle') return secret;
    const roleId = str(cfg.auth.username);
    if (!roleId)
      throw new SecretBackendError('denied', `the Vault integration ${cfg.name} needs a role id (auth.username)`);
    const key = this.tokenKey(cfg);
    const cached = this.tokens.get(key);
    if (!fresh && cached && cached.until > this.now()) return cached.token;
    this.tokens.delete(key);
    const mount = str(cfg.settings.approle_mount) ?? DEFAULT_APPROLE_MOUNT;
    const a = await this.call(cfg, `/v1/auth/${encodeURIComponent(mount)}/login`, {
      method: 'POST',
      body: { role_id: roleId, secret_id: secret },
    });
    if ('error' in a || a.status !== 200) {
      // Vault answers a wrong role or secret id with 400 "invalid role or secret ID".
      if (!('error' in a) && a.status === 400) {
        throw new SecretBackendError('denied', `Vault refused the AppRole login (400)${vaultErrors(a.body)}`);
      }
      throw this.failure(cfg, 'the AppRole login', a);
    }
    const auth = a.body?.auth as { client_token?: unknown; lease_duration?: unknown } | undefined;
    const token = str(auth?.client_token);
    if (!token) throw new SecretBackendError('unavailable', 'Vault answered the AppRole login without a token');
    const lease = typeof auth?.lease_duration === 'number' ? auth.lease_duration : 0;
    this.tokens.set(key, { token, until: this.now() + (lease > 0 ? lease * 800 : NO_LEASE_REUSE_MS) });
    return token;
  }

  /** Key `ref.key` of the KV v2 secret `ref.mount`/`ref.path` (latest version). */
  async read(cfg: IntegrationConfig, ref: { mount: string; path: string; key: string }): Promise<string> {
    const where = `${ref.mount}/${ref.path}`;
    const path = `/v1/${encodeURIComponent(ref.mount)}/data/${encodePath(ref.path)}`;
    let a: Answer | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.token(cfg, attempt > 0);
      a = await this.call(cfg, path, { token });
      // A cached AppRole token may have expired or been revoked: log in again once.
      if (!('error' in a) && a.status === 403 && cfg.auth.method === 'approle' && attempt === 0) continue;
      break;
    }
    if (!a || 'error' in a || a.status !== 200) {
      throw this.failure(cfg, `secret ${where}`, a ?? { error: 'no answer' });
    }
    const data = (a.body?.data as { data?: unknown } | undefined)?.data;
    if (!data || typeof data !== 'object') {
      // A KV v1 mount answers its data one level up; a deleted latest version answers data null.
      throw new SecretBackendError('not_found', `Vault secret ${where} has no data (deleted, or not a KV v2 mount)`);
    }
    const value = (data as Record<string, unknown>)[ref.key];
    if (value === undefined || value === null) {
      throw new SecretBackendError('not_found', `Vault secret ${where} has no key ${ref.key}`);
    }
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  private async probe(
    cfg: IntegrationConfig,
  ): Promise<
    | { ok: true; version: string | null; identity: string | null; policies: string[] }
    | { ok: false; reachable: boolean; revoked: boolean; error: string }
  > {
    const health = await this.call(cfg, '/v1/sys/health?standbyok=true&perfstandbyok=true');
    if ('error' in health) return { ok: false, reachable: false, revoked: false, error: health.error };
    const h = health.body as { initialized?: unknown; sealed?: unknown; version?: unknown } | undefined;
    if (typeof h?.sealed !== 'boolean') {
      return {
        ok: false,
        reachable: true,
        revoked: false,
        error: `the URL answered ${health.status} for /v1/sys/health: not a Vault server`,
      };
    }
    if (h.initialized === false)
      return { ok: false, reachable: true, revoked: false, error: 'Vault is not initialized' };
    if (h.sealed) return { ok: false, reachable: true, revoked: false, error: `Vault at ${this.base(cfg)} is sealed` };
    let token: string;
    try {
      token = await this.token(cfg);
    } catch (err) {
      const e = err as SecretBackendError;
      return { ok: false, reachable: e.reason !== 'unavailable', revoked: e.reason === 'denied', error: e.message };
    }
    const self = await this.call(cfg, '/v1/auth/token/lookup-self', { token });
    if ('error' in self) return { ok: false, reachable: false, revoked: false, error: self.error };
    if (self.status === 403 || self.status === 401) {
      if (cfg.auth.method === 'approle') this.tokens.delete(this.tokenKey(cfg));
      return {
        ok: false,
        reachable: true,
        revoked: true,
        error: `Vault refused the token (${self.status}): revoked, expired or wrong`,
      };
    }
    if (self.status !== 200) {
      return { ok: false, reachable: true, revoked: false, error: this.failure(cfg, 'the token lookup', self).message };
    }
    const d = self.body?.data as { display_name?: unknown; policies?: unknown } | undefined;
    const policies = Array.isArray(d?.policies)
      ? (d.policies as unknown[]).filter((p): p is string => typeof p === 'string')
      : [];
    return { ok: true, version: str(h.version), identity: str(d?.display_name), policies };
  }

  private caps(policies: string[]): IntegrationCapability[] {
    return [
      {
        name: 'secrets.read',
        ok: true,
        missing_scopes: [],
        detail: `KV v2 reads by ref; policies: ${policies.length ? policies.join(', ') : 'none'}`,
      },
      { name: 'secrets.list', ok: false, missing_scopes: [], detail: 'not used: refs name their secret' },
      { name: 'secrets.write', ok: false, missing_scopes: [], detail: 'not used: VibeMachine only reads from Vault' },
    ];
  }

  async test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const r = await this.probe(cfg);
    if (!r.ok) return { ok: false, reachable: r.reachable, capabilities: [], error: r.error };
    return {
      ok: true,
      reachable: true,
      version: r.version,
      identity: r.identity,
      capabilities: this.caps(r.policies),
      error: null,
    };
  }

  async detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    const r = await this.probe(cfg);
    if (!r.ok) {
      if (!r.reachable) throw new Error(r.error);
      return [];
    }
    return this.caps(r.policies);
  }

  async health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome> {
    const r = await this.probe(cfg);
    if (r.ok) return { ok: true };
    return { ok: false, error: r.error, ...(r.revoked ? { revoked: true } : {}) };
  }
}
