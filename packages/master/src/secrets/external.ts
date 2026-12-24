/**
 * External secrets (SPEC §17.44.4, task VM-852): secret refs `<integration>:<mount>/<path>#<key>` resolved through a
 * `secrets` integration (HashiCorp Vault) at use time and kept in memory for `integrations.secret_cache_seconds`.
 *
 * - `resolve` (async) answers a cached value younger than the TTL, else reads the backend (one read per ref at a time).
 *   A value rotated in the backend is therefore picked up within the TTL; an expired entry is never served when the
 *   backend is down: the caller gets a clear 503 naming the integration and the cause.
 * - `peek` (sync) serves callers that cannot wait (`SecretVault.reveal`): a fresh cached value, else it starts a read
 *   and throws 503 (the last failure when there was one, else "not loaded yet"). `refreshTick` keeps the refs in use
 *   fresh (each one read again once it is half a TTL old), so sync callers rarely see that.
 * - Every failed read is a failed health check of the integration (`unavailable` = an outage, `denied` = a refused
 *   credential, failing at once), so two in a row raise its health item; the next good read resolves it.
 * - Access: the integration must exist, be enabled, serve kind `secrets` and, for a project's use, allow the project.
 * - Values are registered with the redactor; errors carry the ref (a name), never a value.
 */
import {
  parseExternalSecretRef,
  SecretBackendError,
  type ExternalSecretRefParts,
  type IntegrationHealthOutcome,
  type SecretBackend,
} from '@vibem/shared';
import { HttpError } from '../errors.js';

/** What the resolver needs of an integration row. */
export interface ExternalSecretIntegration {
  id: string;
  name: string;
  provider: string;
  kinds: readonly string[];
  enabled: boolean;
  allowed_projects: readonly string[];
  health: { state: string };
}

export interface ExternalSecretsDeps {
  /** The integration by name (case-insensitive, as names are unique ignoring case) or by a former name (VM-2322). */
  integration(name: string): ExternalSecretIntegration | undefined;
  /** The integration's backend with its credentials resolved (from the local vault only); undefined = no adapter. */
  backend(row: ExternalSecretIntegration): SecretBackend | undefined;
  /** One read's outcome as a health check of the integration (§17.44.3). */
  reportHealth(row: ExternalSecretIntegration, outcome: IntegrationHealthOutcome): void;
  /** `integrations.secret_cache_seconds` (0 = read on every use). */
  cacheSeconds(): number;
  /** Registers a resolved value with the master's redactor. */
  register?(value: string): void;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

interface Entry {
  value?: string;
  /** When `value` was read. */
  at: number;
  /** Last use by a caller (refreshes stop for refs nobody uses). */
  used: number;
  /** The last failed read (cleared by a good one). */
  error?: HttpError;
}

/** Refs unused this long are no longer refreshed and dropped. */
const IDLE_MS = 3_600_000;
/**
 * How long a value just read serves the sync `peek()` even when the TTL is shorter (0 = read on every use, VM-1285):
 * one use resolves the ref first (prepare/test, a run's `warmSessionSecrets`) and then reads it again synchronously
 * (config, `sessionSecrets`); without it that second read never found a value. Only while the last read succeeded:
 * a failed read ends the grace, so a use whose own read failed never gets the value read before.
 */
const USE_GRACE_MS = 5_000;

export class ExternalSecrets {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(private readonly deps: ExternalSecretsDeps) {}

  /** Whether `ref` is an external ref (not a plain vault secret name). */
  static isRef(ref: string): boolean {
    return parseExternalSecretRef(ref) !== null;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private ttlMs(): number {
    return Math.max(0, this.deps.cacheSeconds()) * 1000;
  }

  /**
   * The integration a ref names, checked for use (404 unknown, 400 not a secrets integration, 503 disabled, 403 not
   * allowed for the project). `opts.projectId` undefined = a master-side use without a project; null = a use for every
   * project (a global pipeline, VM-1218): the integration must not be limited to projects.
   */
  check(
    ref: string,
    opts: { projectId?: string | null } = {},
  ): { parts: ExternalSecretRefParts; row: ExternalSecretIntegration } {
    const parts = parseExternalSecretRef(ref);
    if (!parts) throw HttpError.badRequest(`not an external secret ref: expected <integration>:<mount>/<path>#<key>`);
    const row = this.deps.integration(parts.integration);
    if (!row) {
      throw new HttpError(404, 'not_found', `secret ${ref}: no integration named ${parts.integration}`, {
        reason: 'unknown_reference',
        integration: parts.integration,
      });
    }
    if (!row.kinds.includes('secrets')) {
      throw HttpError.badRequest(`secret ${ref}: integration ${row.name} is not a secrets integration`, {
        reason: 'wrong_kind',
        integration: row.name,
      });
    }
    if (!row.enabled) {
      throw new HttpError(503, 'unavailable', `secret ${ref}: integration ${row.name} is disabled`, {
        reason: 'secret_backend_disabled',
        integration: row.name,
      });
    }
    if (opts.projectId === null && row.allowed_projects.length > 0) {
      throw new HttpError(
        403,
        'forbidden',
        `secret ${ref}: integration ${row.name} is limited to projects, so global pipelines cannot use it`,
      );
    }
    if (
      typeof opts.projectId === 'string' &&
      row.allowed_projects.length > 0 &&
      !row.allowed_projects.includes(opts.projectId)
    ) {
      throw new HttpError(403, 'forbidden', `secret ${ref}: integration ${row.name} is not allowed for this project`);
    }
    return { parts, row };
  }

  /**
   * Why `ref` cannot be written into a reference (write-time check, VM-1217): null when its integration exists and
   * serves `secrets`. Being disabled or not allowed for a project is a use-time error, not a write-time one.
   */
  problem(ref: string): string | null {
    const parts = parseExternalSecretRef(ref);
    if (!parts) return `secret ${ref}: expected <integration>:<mount>/<path>#<key>`;
    const row = this.deps.integration(parts.integration);
    if (!row) return `secret ${ref}: no integration named ${parts.integration}`;
    if (!row.kinds.includes('secrets')) return `secret ${ref}: ${row.name} is not a secrets integration`;
    return null;
  }

  /** The value of `ref`: cached when younger than the TTL, else read from the backend now. */
  async resolve(ref: string, opts: { projectId?: string | null } = {}): Promise<string> {
    const { parts, row } = this.check(ref, opts);
    const entry = this.entries.get(ref);
    const now = this.now();
    if (entry) entry.used = now;
    if (entry?.value !== undefined && now - entry.at < this.ttlMs()) return entry.value;
    return this.read(ref, parts, row);
  }

  /**
   * Sync form for callers that cannot wait: a fresh cached value (fresh = younger than the TTL; or younger than
   * `USE_GRACE_MS` when the last read succeeded, so a use that resolved the ref just before gets it with a TTL of 0),
   * else a read starts in the background and this throws 503 — the last read's error when it failed, else "not loaded
   * yet, retry".
   */
  peek(ref: string, opts: { projectId?: string | null } = {}): string {
    const { parts, row } = this.check(ref, opts);
    const now = this.now();
    let entry = this.entries.get(ref);
    if (!entry) {
      entry = { at: 0, used: now };
      this.entries.set(ref, entry);
    }
    entry.used = now;
    if (entry.value !== undefined) {
      const age = now - entry.at;
      if (age < this.ttlMs() || (!entry.error && age < USE_GRACE_MS)) return entry.value;
    }
    void this.read(ref, parts, row).catch(() => undefined);
    if (entry.error) throw entry.error;
    throw new HttpError(503, 'unavailable', `secret ${ref} is being read from ${row.name}: retry in a moment`, {
      reason: 'secret_pending',
      integration: row.name,
    });
  }

  /** Reads the refs named (e.g. every integration credential that is an external ref); failures are only recorded. */
  async warm(refs: Iterable<string>): Promise<void> {
    const now = this.now();
    await Promise.all(
      [...new Set(refs)].map(async (ref) => {
        let entry = this.entries.get(ref);
        if (!entry) {
          entry = { at: 0, used: now };
          this.entries.set(ref, entry);
        }
        if (entry.value !== undefined && now - entry.at < this.ttlMs() / 2) return;
        try {
          const { parts, row } = this.check(ref);
          await this.read(ref, parts, row);
        } catch {
          // recorded on the entry (read) or a config problem the next use reports
        }
      }),
    );
  }

  /**
   * The periodic pass: refs used within the last hour are read again once half a TTL old (rotation within the TTL for
   * sync callers too); unused ones are dropped. Returns the number of reads started.
   */
  async refreshTick(): Promise<number> {
    const now = this.now();
    const half = this.ttlMs() / 2;
    const due: string[] = [];
    for (const [ref, e] of this.entries) {
      if (now - e.used > IDLE_MS) {
        this.entries.delete(ref);
        continue;
      }
      if (e.value === undefined || now - e.at >= half) due.push(ref);
    }
    await this.warm(due);
    return due.length;
  }

  /**
   * Forgets cached values (all, or those of one integration after its credential or URL changed: also the ones read
   * under a former name of it, VM-2322).
   */
  forget(integration?: string): void {
    const id = integration === undefined ? undefined : this.deps.integration(integration)?.id;
    for (const ref of [...this.entries.keys()]) {
      const named = parseExternalSecretRef(ref)?.integration;
      if (
        integration === undefined ||
        named?.toLowerCase() === integration.toLowerCase() ||
        (id !== undefined && named !== undefined && this.deps.integration(named)?.id === id)
      ) {
        this.entries.delete(ref);
      }
    }
  }

  private read(ref: string, parts: ExternalSecretRefParts, row: ExternalSecretIntegration): Promise<string> {
    const running = this.inflight.get(ref);
    if (running) return running;
    const p = this.readNow(ref, parts, row).finally(() => this.inflight.delete(ref));
    this.inflight.set(ref, p);
    return p;
  }

  private async readNow(ref: string, parts: ExternalSecretRefParts, row: ExternalSecretIntegration): Promise<string> {
    const startedAt = this.now();
    const entry = this.entries.get(ref) ?? { at: 0, used: startedAt };
    this.entries.set(ref, entry);
    let value: string;
    try {
      const backend = this.deps.backend(row);
      if (!backend) {
        throw new HttpError(
          503,
          'unavailable',
          `secret ${ref}: no secrets adapter for provider ${row.provider} on this master`,
          {
            reason: 'secret_backend_unavailable',
            integration: row.name,
          },
        );
      }
      value = await backend.read({ mount: parts.mount, path: parts.path, key: parts.key });
    } catch (err) {
      const error = this.failure(ref, row, err);
      entry.error = error;
      // A ref whose value is gone or refused must not keep serving the old one past its TTL; drop it now on
      // not_found/denied (the backend answered), keep it until the TTL on an outage (sync callers within the TTL).
      const reason = err instanceof SecretBackendError ? err.reason : 'unavailable';
      if (reason !== 'unavailable') delete entry.value;
      if (reason === 'unavailable' || reason === 'denied') {
        this.deps.reportHealth(row, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(reason === 'denied' ? { revoked: true } : {}),
        });
      }
      this.deps.log?.('external secret read failed', { ref, integration: row.name, reason });
      throw error;
    }
    this.deps.register?.(value);
    entry.value = value;
    entry.at = startedAt;
    delete entry.error;
    if (row.health.state !== 'ok') this.deps.reportHealth(row, { ok: true });
    return value;
  }

  private failure(ref: string, row: ExternalSecretIntegration, err: unknown): HttpError {
    if (err instanceof HttpError) return err;
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof SecretBackendError && err.reason === 'not_found') {
      return new HttpError(404, 'not_found', `secret ${ref}: ${message}`, {
        reason: 'secret_not_found',
        integration: row.name,
      });
    }
    const reason =
      err instanceof SecretBackendError && err.reason === 'denied'
        ? 'secret_backend_denied'
        : 'secret_backend_unavailable';
    return new HttpError(503, 'unavailable', `secret ${ref} cannot be read from ${row.name}: ${message}`, {
      reason,
      integration: row.name,
    });
  }
}
