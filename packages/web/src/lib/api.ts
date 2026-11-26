/**
 * The UI's API client: same-origin, the owner session cookie, and the zod-free client core (`@vibem/shared/light`)
 * so no schemas end up in the bundle. Types come from `@vibem/shared` (type-only imports).
 */
import { ApiError, createClient } from '@vibem/shared/light';

export const api = createClient({ baseUrl: '', credentials: 'same-origin', idempotencyKeys: 'auto' });

export { ApiError };

/** A readable one-line message for an error from the API (or anything thrown). */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.status === 0 ? 'The master is not reachable.' : err.message;
  return err instanceof Error ? err.message : String(err);
}
