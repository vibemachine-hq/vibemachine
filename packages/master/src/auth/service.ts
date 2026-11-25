import { createHash, randomBytes } from 'node:crypto';
import type { Repositories, SessionRecord } from '../db/index.js';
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
  repos: Pick<Repositories, 'owner' | 'sessions'>;
  hasher?: PasswordHasher;
  limiter?: LoginRateLimiter;
  /** Clock in ms (tests). */
  now?: () => number;
  sessionTtlMs?: number;
  sessionMaxAgeMs?: number;
  /** Client networks that are the owner without a password (SPEC §12 trusted networks). */
  trustedCidrs?: readonly string[];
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

/** SHA-256 hex of a session/token secret (high-entropy secrets need no slow hash). */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Owner password and cookie sessions (SPEC §12). Throws HttpError for API-visible failures. */
export class AuthService {
  private readonly repos: AuthServiceOptions['repos'];
  private readonly hasher: PasswordHasher;
  private readonly limiter: LoginRateLimiter;
  private readonly now: () => number;
  readonly sessionTtlMs: number;
  readonly sessionMaxAgeMs: number;
  private readonly trusted: TrustedNetworks;
  /** Logins are serialised per process so parallel guesses cannot outrun the failure counter. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: AuthServiceOptions) {
    this.repos = opts.repos;
    this.hasher = opts.hasher ?? argon2idHasher;
    this.now = opts.now ?? Date.now;
    this.limiter = opts.limiter ?? new LoginRateLimiter({ now: this.now });
    this.sessionTtlMs = opts.sessionTtlMs ?? SESSION_TTL_MS;
    this.sessionMaxAgeMs = opts.sessionMaxAgeMs ?? SESSION_MAX_AGE_MS;
    this.trusted = new TrustedNetworks(opts.trustedCidrs ?? []);
  }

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

  /** First-run setup: sets the password if none exists yet and opens a session. */
  async setup(password: string, client: ClientInfo): Promise<NewSession> {
    if (!this.setupRequired()) throw HttpError.conflict('owner password is already set');
    const hash = await this.hasher.hash(password);
    // A concurrent setup may have won while hashing; the insert only succeeds once.
    if (!this.repos.owner.initialize(hash)) throw HttpError.conflict('owner password is already set');
    return this.openSession(client);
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
      throw new HttpError(401, 'unauthorized', 'wrong password');
    }
    this.limiter.succeed(client.ip);
    return this.openSession(client);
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
    if (session) this.repos.sessions.delete(session.id);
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
