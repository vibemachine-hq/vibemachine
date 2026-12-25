/** Placeholder written instead of a secret value. */
export const REDACTED = '[REDACTED]';

/** Object keys whose values are always redacted (case-insensitive, matched on the last path segment). */
const SECRET_KEYS =
  /^(password|passwd|secret|token|api[_-]?key|master[_-]?key|authorization|cookie|set-cookie|private[_-]?key|.*_token|.*_secret)$/i;

/** Query parameter names whose values are always redacted in logged URLs (case-insensitive). */
const SECRET_QUERY_KEYS =
  /^(password|passwd|secret|token|access[_-]?token|auth|key|api[_-]?key|sig|signature|code|.*_token|.*_secret)$/i;

/**
 * Returns `url` with the values of secret-looking query parameters replaced by `[REDACTED]`. The path is kept as is;
 * pattern redaction (token shapes anywhere in the string) is left to `Redactor.redactString`.
 */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const path = url.slice(0, q);
  const query = url
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      let key = pair.slice(0, eq);
      try {
        key = decodeURIComponent(key.replace(/\+/g, ' '));
      } catch {
        // keep the raw key
      }
      return SECRET_QUERY_KEYS.test(key) ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
    })
    .join('&');
  return `${path}?${query}`;
}

/** Well-known secret shapes, redacted wherever they appear inside strings. */
const SECRET_PATTERNS: RegExp[] = [
  // Distinctive prefixes match anywhere, not only at a word boundary: JSON-escaped (`\\nvbm_…`) or URL-encoded
  // (`%3Dvbm_…`) text puts a letter right before them, which hid join tokens from the word-boundary form (task VM-181).
  /sk-ant-[A-Za-z0-9_-]{8,}/g, // Anthropic keys
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /vg[rn]_[A-Za-z0-9_-]{32}/g, // Git proxy tokens remain valid after restart, when only hashes are available.
  /vbm_[A-Za-z0-9_-]{16,}/g, // VibeMachine API and join tokens (`TOKEN_SECRET_PREFIX`)
  /\bvibem_[A-Za-z0-9_-]{16,}/g, // legacy VibeMachine token shape
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  // Task 240: JWTs (Codex/ChatGPT OAuth access and id tokens), PEM private keys, Gitea-style 40-hex tokens next to a
  // token-ish key or the `token` auth scheme (plain git SHAs elsewhere stay readable), passwords in URLs and
  // env-style `*_TOKEN=…` assignments.
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /(\b(?:token|access_token|password|passwd|secret)["']?\s*[=:]\s*["']?)[0-9a-f]{40}\b/gi,
  /(\btoken\s+)[0-9a-f]{40}\b/gi,
  // Starts at `://`: looking for the scheme from every word start took seconds in a long value like `a-a-a-…` (VM-3061).
  /((?<=[a-z0-9+.-]):\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi,
  /(\b[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY)\s*=\s*["']?)[^\s'"]{8,}/g,
];

/** A text to look for, and the length of the registered value it stands for. */
interface ValueForm {
  text: string;
  length: number;
}

/** `value` as it stands inside JSON text: once for a JSON line, twice for JSON output quoted in one. */
function valueForms(value: string): ValueForm[] {
  const once = JSON.stringify(value).slice(1, -1);
  const twice = JSON.stringify(once).slice(1, -1);
  return [...new Set([value, once, twice])].map((text) => ({ text, length: value.length }));
}

const longestFirst = (a: ValueForm, b: ValueForm) => b.text.length - a.text.length;

/**
 * `text` with every value of at least `minLength` characters replaced by `mask`, longest value first: one that
 * contains another is replaced whole. For code that knows its values and has no `Redactor`.
 */
export function maskValues(
  text: string,
  values: Iterable<string | null | undefined>,
  { mask = REDACTED, minLength = 4 }: { mask?: string; minLength?: number } = {},
): string {
  const known = [...values].filter((v): v is string => !!v && v.length >= minLength);
  return known.sort((a, b) => b.length - a.length).reduce((out, v) => out.split(v).join(mask), text);
}

/**
 * Redacts secrets from log records and other output: known secret keys, well-known token patterns and any exact
 * values registered with `addSecret` (e.g. values from the secrets vault).
 */
export class Redactor {
  private readonly values = new Set<string>();
  /** Every form of every value, longest first: a form that contains another is replaced whole. Built on use. */
  private sorted: ValueForm[] | undefined;

  addSecret(value: string): void {
    if (value.length < 4 || this.values.has(value)) return;
    this.values.add(value);
    this.sorted = undefined;
  }

  removeSecret(value: string): void {
    if (this.values.delete(value)) this.sorted = undefined;
  }

  private forms(): ValueForm[] {
    return (this.sorted ??= [...this.values].flatMap(valueForms).sort(longestFirst));
  }

  /**
   * `own`: values the caller knows itself, replaced by `mask` in one pass with the registered ones. Masking them
   * before or after this call would break up a longer value of the other set.
   */
  redactString(input: string, own: readonly string[] = [], mask = REDACTED): string {
    let out = input;
    const ownForms = own.filter((v) => v.length >= 4).flatMap(valueForms);
    // The sort is stable: a value in both sets gets the caller's mask.
    const forms = ownForms.length ? [...ownForms, ...this.forms()].sort(longestFirst) : this.forms();
    const masked = new Set(ownForms.map((f) => f.text));
    for (const { text } of forms)
      if (out.includes(text)) out = out.split(text).join(masked.has(text) ? mask : REDACTED);
    for (const pattern of SECRET_PATTERNS) {
      out = out.replace(pattern, (match, prefix: unknown) =>
        typeof prefix === 'string' && match.startsWith(prefix) ? `${prefix}${REDACTED}` : REDACTED,
      );
    }
    return out;
  }

  /**
   * Replaces only registered exact values (also as JSON text holds them) of at least `minLength` characters (no patterns, no keys) in every string of
   * a JSON value — for text that is stored as entered (task bodies, memory, inbox), where pattern matches would mangle
   * legitimate content and a very short vault value would wipe ordinary words (task 246). Returns the input itself
   * when nothing matched.
   */
  redactValues<T>(input: T, minLength = 8): T {
    const values = this.forms().filter((f) => f.length >= minLength);
    if (values.length === 0) return input;
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') {
        let out = v;
        for (const { text } of values) if (out.includes(text)) out = out.split(text).join(REDACTED);
        return out;
      }
      if (Array.isArray(v)) {
        const arr = v.map(walk);
        return arr.some((x, i) => x !== v[i]) ? arr : v;
      }
      if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
        let changed = false;
        const obj: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) {
          obj[k] = walk(x);
          if (obj[k] !== x) changed = true;
        }
        return changed ? obj : v;
      }
      return v;
    };
    return walk(input) as T;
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
      // A copy with the same prototype, built without calling the (sub)class constructor: constructors that take
      // other arguments than a message (ConfigValidationError(layer, issues)) would throw here, inside a log hook
      // (task 429).
      const err = Object.create(Object.getPrototypeOf(input) as object) as Error;
      seen.set(input, err);
      const own = (key: string, value: unknown) =>
        Object.defineProperty(err, key, { value, writable: true, configurable: true, enumerable: false });
      own('message', this.redactString(String(input.message)));
      if (input.name !== err.name) own('name', input.name);
      if (input.stack) own('stack', this.redactString(input.stack));
      if ('cause' in input && input.cause !== undefined) own('cause', this.walk(input.cause, seen));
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
