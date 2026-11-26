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
  if (err instanceof ApiError) return err.status === 0 ? 'The master is not reachable.' : sentence(err.message);
  return sentence(err instanceof Error ? err.message : String(err));
}

function sentence(msg: string): string {
  const t = msg.trim();
  if (!t) return t;
  const cap = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?…)]$/.test(cap) ? cap : `${cap}.`;
}
