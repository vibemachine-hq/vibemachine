/**
 * The UI's API client: same-origin, the owner session cookie, and the zod-free client core (`@vibem/shared/light`)
 * so no schemas end up in the bundle. Types come from `@vibem/shared` (type-only imports).
 */
import { ApiError, createClient, type FetchLike } from '@vibem/shared/light';
import { noteMasterTime } from './masterClock.js';

export const api = createClient({
  baseUrl: '',
  credentials: 'same-origin',
  idempotencyKeys: 'auto',
  fetch: async (url, init) => {
    const res = await globalThis.fetch(url, init);
    noteMasterTime(init.method, res.headers?.get('date'));
    return res;
  },
});

/** The browser refuses keepalive requests whose bodies are together above 64 KiB; some room for what it counts too. */
export const KEEPALIVE_MAX_BYTES = 60 * 1024;
let keepaliveBytes = 0;

/** `fetch` with `keepalive` while the bodies on their way fit its limit; a larger one goes the normal way (best effort). */
export const keepaliveFetch: FetchLike = async (url, init) => {
  const size = new TextEncoder().encode(init.body ?? '').length;
  if (keepaliveBytes + size > KEEPALIVE_MAX_BYTES) return globalThis.fetch(url, init);
  keepaliveBytes += size;
  try {
    return await globalThis.fetch(url, { ...init, keepalive: true });
  } finally {
    keepaliveBytes -= size;
  }
};

/** The client for requests that must outlive the page: sent when it is hidden, closed or reloaded. */
export const leavingApi = createClient({
  baseUrl: '',
  credentials: 'same-origin',
  idempotencyKeys: 'auto',
  fetch: keepaliveFetch,
});

export { ApiError };

/**
 * A readable one-line message for an error from the API (or anything thrown). Server messages are lowercase
 * fragments ("project not found"); shown on their own they start with a capital and end with a full stop.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError && err.status === 0) {
    // The browser knows it has no network (VM-2090): say so, and that nothing was sent.
    return globalThis.navigator?.onLine === false
      ? 'You are offline: nothing was sent. Try again when the connection is back.'
      : 'The master is not reachable.';
  }
  if (err instanceof ApiError) {
    const issues = issueLines(err);
    if (!issues.length) return sentence(err.message);
    // The master's own message is a bare "invalid request body" (or repeats an issue): the issues say it all (VM-2096).
    const top = err.message.trim();
    const generic = GENERIC_INVALID.test(top) || issues.some((i) => i.message === top);
    const lines = issues.map((i) => sentence(i.field ? `${i.field}: ${plainIssue(i.message)}` : plainIssue(i.message)));
    const more = issues.length > MAX_ISSUES ? ` (${issues.length - MAX_ISSUES} more)` : '';
    return [...(generic ? [] : [sentence(top)]), ...lines.slice(0, MAX_ISSUES)].join(' ') + more;
  }
  return sentence(err instanceof Error ? err.message : String(err));
}

/** Master messages that only say "the request was refused" and leave the reason to the issues. */
const GENERIC_INVALID =
  /^(invalid (request )?(body|query|params|querystring|request)|invalid \w+ config|(body|querystring|params)\/)/i;
const MAX_ISSUES = 3;

/**
 * The field issues of a 400 (VM-2096): the master's `validation_failed` details `[{path: 'body.name', message}]` (or a
 * schema's `{instancePath: '/name', message}`), each with a readable field label ("Name", "File max mb"); none for a
 * plain error.
 */
export function issueLines(err: unknown): { field: string | null; message: string }[] {
  if (!(err instanceof ApiError) || err.status !== 400 || !Array.isArray(err.details)) return [];
  const out: { field: string | null; message: string }[] = [];
  for (const d of err.details as unknown[]) {
    if (!d || typeof d !== 'object') continue;
    const { path, instancePath, message } = d as { path?: unknown; instancePath?: unknown; message?: unknown };
    if (typeof message !== 'string' || !message.trim()) continue;
    const raw = typeof path === 'string' ? path.replace(/^(body|query|params)\.?/, '') : instancePath;
    const parts = typeof raw === 'string' ? raw.split(/[./]/).filter((x) => x !== '' && !/^\d+$/.test(x)) : [];
    const last = parts.at(-1);
    out.push({ field: last ? fieldLabel(last) : null, message: message.trim() });
  }
  return out;
}

/** `file_max_mb` → "File max mb", `remote` → "Remote". */
function fieldLabel(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

/**
 * A schema library's raw issue in plain words (VM-2096): "Too big: expected number to be <=24" → "at most 24",
 * "Invalid input: expected string, received undefined" → "required". Messages the master wrote itself stay as they are.
 */
export function plainIssue(message: string): string {
  const m = message.trim();
  let r: RegExpMatchArray | null;
  if ((r = m.match(/^Too (big|small): expected (\w+) to (?:have|be) ([<>]=?)\s*(-?[\d.]+)\s*(\w+)?$/))) {
    const [, , kind, op, n, unit] = r;
    const count = unit ?? (kind === 'string' ? 'characters' : kind === 'array' || kind === 'set' ? 'items' : '');
    if (op === '>=' && n === '1' && count) return 'must not be empty';
    const what = count ? `${n} ${Number(n) === 1 ? count.replace(/s$/, '') : count}` : n!;
    return op === '<='
      ? `at most ${what}`
      : op === '<'
        ? `less than ${what}`
        : op === '>='
          ? `at least ${what}`
          : `more than ${what}`;
  }
  if (/^Invalid input: expected (int|integer), received (?!undefined)/i.test(m)) return 'must be a whole number';
  if ((r = m.match(/^Invalid input: expected (\w+), received (\w+)$/))) {
    return r[2] === 'undefined' ? 'required' : `must be ${/^[aeiou]/.test(r[1]!) ? 'an' : 'a'} ${r[1]}`;
  }
  if ((r = m.match(/^Invalid option: expected one of (.+)$/)))
    return `one of ${r[1]!.replace(/"/g, '').split('|').join(', ')}`;
  if (/^Invalid string: must match pattern/.test(m)) return 'contains characters that are not allowed';
  if ((r = m.match(/^Unrecognized keys?: (.+)$/))) return `unknown field ${r[1]}`;
  return m;
}

function sentence(msg: string): string {
  const t = msg.trim();
  if (!t) return t;
  // A leading identifier (a config key like `controllers.allow_approvals`, a path) keeps its case (VM-656).
  const cap = /^[a-z][\w-]*[._/][\w./-]*/.test(t) ? t : t[0]!.toUpperCase() + t.slice(1);
  return /[.!?…)]$/.test(cap) ? cap : `${cap}.`;
}

/**
 * The request body field a 400 names (VM-2055): the first issue's path (`body.name` from the API's validation, `/name`
 * from a schema `instancePath`) or `details.field`; null when the error names none. Lets a form mark the field at
 * fault (`aria-invalid`).
 */
export function errorField(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 400) return null;
  const d = err.details;
  if (Array.isArray(d)) {
    const issue = d[0] as { path?: unknown; instancePath?: unknown } | undefined;
    const raw = typeof issue?.path === 'string' ? issue.path.replace(/^body\.?/, '') : issue?.instancePath;
    if (typeof raw !== 'string') return null;
    return raw.split(/[./]/).find((part) => part !== '') ?? null;
  }
  const field = (d as { field?: unknown } | undefined)?.field;
  return typeof field === 'string' && field ? field : null;
}

/** The entity's version now, when a write was refused because it changed since it was read (409 `version_conflict`). */
export function conflictVersion(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.code !== 'version_conflict') return null;
  const version = (err.details as { current?: { version?: unknown } } | undefined)?.current?.version;
  return typeof version === 'number' ? version : null;
}

/** A 404 from the API: the thing does not exist (an empty state), not a failure (red text) — VM-413. */
export function isNotFound(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}
