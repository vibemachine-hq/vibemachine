/** Placeholder written instead of a secret value. */
export const REDACTED = '[REDACTED]';

/** Object keys whose values are always redacted (case-insensitive, matched on the last path segment). */
const SECRET_KEYS =
  /^(password|passwd|secret|token|api[_-]?key|authorization|cookie|set-cookie|private[_-]?key|.*_token|.*_secret)$/i;

/** Well-known secret shapes, redacted wherever they appear inside strings. */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g, // Anthropic keys
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bvibem_[A-Za-z0-9_-]{16,}/g, // VibeMachine API tokens
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
];

/**
 * Redacts secrets from log records and other output: known secret keys, well-known token patterns and any exact
 * values registered with `addSecret` (e.g. values from the secrets vault).
 */
export class Redactor {
  private readonly values = new Set<string>();

  addSecret(value: string): void {
    if (value.length >= 4) this.values.add(value);
  }

  removeSecret(value: string): void {
    this.values.delete(value);
  }

  redactString(input: string): string {
    let out = input;
    for (const value of this.values) out = out.split(value).join(REDACTED);
    for (const pattern of SECRET_PATTERNS) {
      out = out.replace(pattern, (match, prefix: unknown) =>
        typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}${REDACTED}` : REDACTED,
      );
    }
    return out;
  }

  /** Returns a redacted deep copy; never mutates the input. Handles cycles and Errors. */
  redact<T>(input: T): T {
    return this.walk(input, new WeakMap()) as T;
  }

  private walk(input: unknown, seen: WeakMap<object, unknown>): unknown {
    if (typeof input === 'string') return this.redactString(input);
    if (input === null || typeof input !== 'object') return input;
    if (seen.has(input)) return seen.get(input);
    if (Array.isArray(input)) {
      const arr: unknown[] = [];
      seen.set(input, arr);
      for (const item of input) arr.push(this.walk(item, seen));
      return arr;
    }
    if (input instanceof Error) {
      const err = new (input.constructor as ErrorConstructor)(this.redactString(input.message));
      seen.set(input, err);
      err.name = input.name;
      if (input.stack) err.stack = this.redactString(input.stack);
      for (const [k, v] of Object.entries(input)) {
        (err as unknown as Record<string, unknown>)[k] = SECRET_KEYS.test(k) ? REDACTED : this.walk(v, seen);
      }
      return err;
    }
    // Only plain objects are copied; class instances (requests, sockets, dates…) are left to pino serializers.
    const proto: unknown = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return input;
    const out: Record<string, unknown> = {};
    seen.set(input, out);
    for (const [k, v] of Object.entries(input)) {
      out[k] = SECRET_KEYS.test(k) && v != null && v !== '' ? REDACTED : this.walk(v, seen);
    }
    return out;
  }
}
