import { HttpError } from '../errors.js';

/**
 * 403 when a non-owner request sets one of `fields` (task VM-346): routes the global controller may call keep some
 * fields — credentials, secret values, where a credential is sent — the owner's.
 */
export function ownerOnlyFields(body: object, fields: readonly string[]): void {
  const denied = fields.filter((f) => (body as Record<string, unknown>)[f] !== undefined);
  if (denied.length > 0) {
    throw new HttpError(403, 'forbidden', `only the owner can change ${denied.join(', ')}`, { fields: denied });
  }
}
