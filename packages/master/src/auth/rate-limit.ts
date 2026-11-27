/**
 * Login rate limiting (SPEC §12): each client key (IP) may fail `maxFailures` times within `windowMs`; further
 * attempts are refused until the oldest failure in the window expires. A successful login clears the key.
 * In memory: a master restart resets it, which is acceptable for a single-owner system.
 */
export interface LoginRateLimitOptions {
  maxFailures?: number;
  windowMs?: number;
  /** Upper bound of tracked keys; the oldest are dropped first (memory cap against address spraying). */
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Seconds until the next attempt is allowed (0 when allowed). */
  retryAfterS: number;
}

export class LoginRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: LoginRateLimitOptions = {}) {
    this.maxFailures = opts.maxFailures ?? 5;
    this.windowMs = opts.windowMs ?? 15 * 60_000;
    this.maxKeys = opts.maxKeys ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  check(key: string): RateLimitDecision {
    const recent = this.recent(key);
    if (recent.length < this.maxFailures) return { allowed: true, retryAfterS: 0 };
    const oldest = recent[recent.length - this.maxFailures] as number;
    return { allowed: false, retryAfterS: Math.max(1, Math.ceil((oldest + this.windowMs - this.now()) / 1000)) };
  }

  /** Failures left before `key` is locked out (task 387: shown on the login screen). */
  remaining(key: string): number {
    return Math.max(0, this.maxFailures - this.recent(key).length);
  }

  fail(key: string): void {
    const recent = this.recent(key);
    recent.push(this.now());
    this.failures.delete(key);
    this.failures.set(key, recent);
    while (this.failures.size > this.maxKeys) {
      const first = this.failures.keys().next().value as string;
      this.failures.delete(first);
    }
  }

  succeed(key: string): void {
    this.failures.delete(key);
  }

  private recent(key: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }
}
