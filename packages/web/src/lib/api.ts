/**
 * The UI's API client: same-origin, the owner session cookie, and the zod-free client core (`@vibem/shared/light`)
 * so no schemas end up in the bundle. Types come from `@vibem/shared` (type-only imports).
 */
import { ApiError, createClient } from '@vibem/shared/light';

export const api = createClient({ baseUrl: '', credentials: 'same-origin', idempotencyKeys: 'auto' });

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
  if (err instanceof ApiError) return sentence(err.message);
  return sentence(err instanceof Error ? err.message : String(err));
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

/** A 404 from the API: the thing does not exist (an empty state), not a failure (red text) — VM-413. */
export function isNotFound(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}
