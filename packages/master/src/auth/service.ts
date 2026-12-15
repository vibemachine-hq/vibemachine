import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Repositories, SessionRecord } from '../db/index.js';
import type { AuthMe } from '@vibem/shared';
import { HttpError } from '../errors.js';
import { TrustedNetworks } from './network.js';
import { argon2idHasher, type PasswordHasher } from './password.js';
import { LoginRateLimiter } from './rate-limit.js';

/** Sliding idle expiry of owner sessions: 48 h without activity → login again (decision 40). */
export const SESSION_TTL_MS = 48 * 60 * 60_000;
/** Absolute session lifetime: a session ends 30 days after login even with constant activity (decision 40). */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** Sessions are refreshed (last_seen + sliding expiry) at most this often, so reads don't write on every request. */
export const SESSION_TOUCH_INTERVAL_MS = 60_000;

export interface AuthServiceOptions {
  /** `events` audits password changes and sign-outs (task 370); absent in tests that do not care. */
  repos: Pick<Repositories, 'owner' | 'sessions'> & Partial<Pick<Repositories, 'events'>>;
  /** Commits a password change and its audit entry together (the database transaction). */
  transaction?: <T>(fn: () => T) => T;
  hasher?: PasswordHasher;
  limiter?: LoginRateLimiter;
  /** Clock in ms (tests). */
  now?: () => number;
  sessionTtlMs?: number;
  sessionMaxAgeMs?: number;
  /** Client networks that are the owner without a password (SPEC §12 trusted networks). */
  trustedCidrs?: readonly string[];
  /**
   * One-time first-run setup code (`VIBEM_SETUP_CODE`); generated when absent. Required by `setup` so a LAN device or
   * run container cannot claim a fresh master before the owner (SPEC §12, task 239).
   */
  setupCode?: string;
}

export interface ClientInfo {
  ip: string;
  userAgent?: string | undefined;
}

export interface NewSession {
  /** Cookie value; only its SHA-256 is stored. */
  secret: string;
  session: SessionRecord;
}

/** Alphabet of generated setup codes: Crockford base32 (no I, L, O, U — nothing to misread in a log). */
const SETUP_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A fresh setup code: 16 base32 characters (80 bits) in groups of four, e.g. `7KQ2-M9XD-…`. */
export function generateSetupCode(): string {
  const chars = [...randomBytes(16)].map((b) => SETUP_CODE_ALPHABET[b & 31]).join('');
  return chars.match(/.{4}/g)!.join('-');
}

/** Codes compare case-insensitively, ignoring spaces and dashes (people retype them from a log). */
export function normalizeSetupCode(code: string): string {
  return code.replace(/[\s-]+/g, '').toUpperCase();
}

/** SHA-256 hex of a session/token secret (high-entropy secrets need no slow hash). */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Owner password and cookie sessions (SPEC §12). Throws HttpError for API-visible failures. */
export class AuthService {
  private readonly repos: AuthServiceOptions['repos'];
  private readonly transaction: <T>(fn: () => T) => T;
  private readonly hasher: PasswordHasher;
  private readonly limiter: LoginRateLimiter;
  private readonly now: () => number;
  readonly sessionTtlMs: number;
  readonly sessionMaxAgeMs: number;
  private readonly trusted: TrustedNetworks;
  /** The current one-time setup code (normalised); meaningless once a password exists. */
  private readonly setupCodeValue: string;
  readonly setupCodeGenerated: boolean;
  /** Logins are serialised per process so parallel guesses cannot outrun the failure counter. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly endedListeners = new Set<() => void>();

  /**
   * Called after sessions were signed out (one revoked, the others revoked, a password change, a logout): live event
   * streams recheck their login at once instead of at their next event or ping (VM-2089). Returns the unsubscribe.
   */
  onSessionsEnded(fn: () => void): () => void {
    this.endedListeners.add(fn);
    return () => {
      this.endedListeners.delete(fn);
    };
  }

  private sessionsEnded(): void {
    for (const fn of [...this.endedListeners]) {
      try {
        fn();
      } catch {
        // a listener's failure must not fail the sign-out
      }
    }
  }

  constructor(opts: AuthServiceOptions) {
    this.repos = opts.repos;
    this.transaction = opts.transaction ?? ((fn) => fn());
    this.hasher = opts.hasher ?? argon2idHasher;
    this.now = opts.now ?? Date.now;
    this.limiter = opts.limiter ?? new LoginRateLimiter({ now: this.now });
    this.sessionTtlMs = opts.sessionTtlMs ?? SESSION_TTL_MS;
    this.sessionMaxAgeMs = opts.sessionMaxAgeMs ?? SESSION_MAX_AGE_MS;
    this.trusted = new TrustedNetworks(opts.trustedCidrs ?? []);
    this.setupCodeGenerated = !opts.setupCode;
    this.setupCodeDisplay = opts.setupCode ?? generateSetupCode();
    this.setupCodeValue = normalizeSetupCode(this.setupCodeDisplay);
  }

  /** The setup code as printed in the startup log (only shown while setup is pending). */
  readonly setupCodeDisplay: string;

  /** Seconds until an expiry on the service clock (the cookie's Max-Age). */
  secondsUntil(expiresAt: string): number {
    return Math.max(0, Math.floor((Date.parse(expiresAt) - this.now()) / 1000));
  }

  /** True when the client address (already resolved through trusted proxies) is in a trusted network. */
  isTrusted(ip: string | undefined): boolean {
    return this.trusted.contains(ip);
  }

  setupRequired(): boolean {
    return this.repos.owner.get() === undefined;
  }

  /** Setup time and the install's first succeeded run (VM-1657), for the owner's `GET /auth/me`. */
  firstRun(): AuthMe['first_run'] {
    const row = this.repos.owner.firstRun?.();
    if (!row) return undefined;
    const seconds = row.run_at
      ? Math.max(0, Math.round((Date.parse(row.run_at) - Date.parse(row.setup_at)) / 1000))
      : null;
    return { setup_at: row.setup_at, run_id: row.run_id, run_at: row.run_at, seconds };
  }

  /** First-run setup: sets the password if none exists yet and opens a session. */
  async setup(password: string, setupCode: string, client: ClientInfo): Promise<NewSession> {
    this.checkSetupCode(setupCode, client);
    const hash = await this.hasher.hash(password);
    // A concurrent setup may have won while hashing; the insert only succeeds once.
    if (!this.repos.owner.initialize(hash)) throw HttpError.conflict('owner password is already set');
    return this.openSession(client);
  }

  /**
   * Checks the setup code without using it up (the wizard's pre-setup calls, task VM-44): 409 once a password is set,
   * 429 while the client is locked out, 403 for a wrong code (counted as a failed attempt).
   */
  checkSetupCode(setupCode: string, client: ClientInfo): void {
    if (!this.setupRequired()) throw HttpError.conflict('owner password is already set');
    // Wrong codes count as failed logins of the client, so the code cannot be brute-forced either.
    const decision = this.limiter.check(client.ip);
    if (!decision.allowed) {
      throw new HttpError(429, 'rate_limited', 'too many failed attempts; try again later', {
        retry_after_s: decision.retryAfterS,
      });
    }
    if (!this.setupCodeMatches(setupCode)) {
      this.limiter.fail(client.ip);
      throw new HttpError(403, 'forbidden', 'wrong or missing setup code (printed in the master log at startup)', {
        reason: 'setup_code',
      });
    }
  }

  private setupCodeMatches(code: string): boolean {
    const a = createHash('sha256').update(normalizeSetupCode(code)).digest();
    const b = createHash('sha256').update(this.setupCodeValue).digest();
    return timingSafeEqual(a, b);
  }

  async login(password: string, client: ClientInfo): Promise<NewSession> {
    const run = this.queue.then(() => this.loginNow(password, client));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async loginNow(password: string, client: ClientInfo): Promise<NewSession> {
    const decision = this.limiter.check(client.ip);
    if (!decision.allowed) {
      throw new HttpError(429, 'rate_limited', 'too many failed logins; try again later', {
        retry_after_s: decision.retryAfterS,
      });
    }
    const owner = this.repos.owner.get();
    if (!owner) throw HttpError.conflict('owner password is not set; use /auth/setup', { reason: 'setup_required' });
    if (!(await this.hasher.verify(owner.password_hash, password))) {
      this.limiter.fail(client.ip);
      throw new HttpError(401, 'unauthorized', 'wrong password', {
        remaining_attempts: this.limiter.remaining(client.ip),
      });
    }
    this.limiter.succeed(client.ip);
    return this.openSession(client);
  }

  /**
   * Re-entered owner password for a sensitive action (danger switches, task 319): same rate limit as logins, no
   * session. 429 while the client is locked out; false for a wrong password.
   */
  async verifyPassword(password: string, ip = 'local'): Promise<boolean> {
    const run = this.queue.then(async () => {
      const decision = this.limiter.check(ip);
      if (!decision.allowed) {
        throw new HttpError(429, 'rate_limited', 'too many wrong passwords; try again later', {
          retry_after_s: decision.retryAfterS,
        });
      }
      const owner = this.repos.owner.get();
      const ok = owner ? await this.hasher.verify(owner.password_hash, password) : false;
      if (ok) this.limiter.succeed(ip);
      else this.limiter.fail(ip);
      return ok;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Changes the owner password (task 370): the current one is checked like a login (rate limited per client, 401 when
   * wrong); every session except `keepSessionId` (the caller's) is signed out; audited as `auth.password_changed`.
   */
  async changePassword(
    current: string,
    next: string,
    keepSessionId: string | null,
    client: ClientInfo,
    actor = 'owner',
  ): Promise<number> {
    if (!(await this.verifyPassword(current, client.ip))) {
      throw new HttpError(401, 'unauthorized', 'wrong current password');
    }
    if (current === next) {
      throw new HttpError(400, 'validation_failed', 'the new password must differ from the current one', [
        { path: 'body.new_password', message: 'same as the current password' },
      ]);
    }
    const hash = await this.hasher.hash(next);
    const signedOut = this.transaction(() => {
      this.repos.owner.setPassword(hash);
      const n = this.repos.sessions.deleteAllExcept(keepSessionId);
      this.repos.events?.append({
        type: 'auth.password_changed',
        actor,
        summary: `owner password changed${n > 0 ? ` (${n} other session${n === 1 ? '' : 's'} signed out)` : ''}`,
        data: { sessions_signed_out: n, ip: client.ip },
      });
      return n;
    });
    if (signedOut > 0) this.sessionsEnded();
    return signedOut;
  }

  /** Live sessions, most recently active first (expired ones are dropped first). */
  listSessions(): SessionRecord[] {
    this.repos.sessions.deleteExpired(new Date(this.now()).toISOString());
    return this.repos.sessions.list();
  }

  /** Signs out one session (404 when unknown); audited as `auth.session_revoked`. */
  revokeSession(id: string, actor = 'owner'): void {
    this.transaction(() => {
      if (!this.repos.sessions.delete(id)) throw HttpError.notFound('session not found');
      this.repos.events?.append({
        type: 'auth.session_revoked',
        actor,
        summary: 'owner session signed out',
        data: { session_id: id },
      });
    });
    this.sessionsEnded();
  }

  /** Signs out every session but `keepId`; audited as `auth.sessions_revoked`. */
  revokeOtherSessions(keepId: string | null, actor = 'owner'): number {
    const n = this.transaction(() => {
      const n = this.repos.sessions.deleteAllExcept(keepId);
      if (n > 0) {
        this.repos.events?.append({
          type: 'auth.sessions_revoked',
          actor,
          summary: `${n} other owner session${n === 1 ? '' : 's'} signed out`,
          data: { signed_out: n },
        });
      }
      return n;
    });
    if (n > 0) this.sessionsEnded();
    return n;
  }

  /** Passive streams must not count as activity or extend a browser login. */
  sessionActive(id: string): boolean {
    const expiry = this.repos.sessions.expiresAt(id);
    return expiry !== undefined && Date.parse(expiry) > this.now();
  }

  /** Resolves a cookie secret to a live session (refreshing it), or undefined. */
  resolveSession(secret: string | undefined): SessionRecord | undefined {
    return this.checkSession(secret)?.session;
  }

  /**
   * Like `resolveSession`, and reports whether the expiry slid on this call — the caller then re-issues the cookie
   * with a fresh Max-Age so the browser keeps it as long as the server does (task 123).
   */
  checkSession(secret: string | undefined): { session: SessionRecord; slid: boolean } | undefined {
    if (!secret) return undefined;
    const session = this.repos.sessions.findByHash(hashSecret(secret));
    if (!session) return undefined;
    const now = this.now();
    if (Date.parse(session.expires_at) <= now) {
      this.repos.sessions.delete(session.id);
      return undefined;
    }
    if (now - Date.parse(session.last_seen_at) >= SESSION_TOUCH_INTERVAL_MS) {
      const expires_at = new Date(this.expiryFrom(now, Date.parse(session.created_at))).toISOString();
      const last_seen_at = new Date(now).toISOString();
      this.repos.sessions.touch(session.id, expires_at, last_seen_at);
      return { session: { ...session, last_seen_at, expires_at }, slid: true };
    }
    return { session, slid: false };
  }

  logout(secret: string | undefined): void {
    const session = secret ? this.repos.sessions.findByHash(hashSecret(secret)) : undefined;
    if (session && this.repos.sessions.delete(session.id)) this.sessionsEnded();
  }

  /** Next expiry: `sessionTtlMs` after the activity, never past `sessionMaxAgeMs` after the login. */
  private expiryFrom(activity: number, createdAt: number): number {
    return Math.min(activity + this.sessionTtlMs, createdAt + this.sessionMaxAgeMs);
  }

  private openSession(client: ClientInfo): NewSession {
    this.repos.sessions.deleteExpired(new Date(this.now()).toISOString());
    const secret = randomBytes(32).toString('base64url');
    const session = this.repos.sessions.create({
      hash: hashSecret(secret),
      expires_at: new Date(this.expiryFrom(this.now(), this.now())).toISOString(),
      ip: client.ip,
      user_agent: client.userAgent?.slice(0, 512) ?? null,
    });
    return { secret, session };
  }
}
