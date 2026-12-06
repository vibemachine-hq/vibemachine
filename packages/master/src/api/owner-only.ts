import { explicitPermission } from '../auth/permissions.js';
import { HttpError } from '../errors.js';

/**
 * 403 when a non-owner request sets one of `fields` (task VM-346): routes the global controller may call keep some
 * fields — credentials, secret values, where a credential is sent — the owner's. `open` (task VM-917, asked only when
 * such a field is set): whether the caller's permissions open them — see {@link permissionOpens}.
 */
export function ownerOnlyFields(body: object, fields: readonly string[], open?: () => boolean): void {
  const denied = fields.filter((f) => (body as Record<string, unknown>)[f] !== undefined);
  if (denied.length > 0 && !open?.()) {
    throw new HttpError(403, 'forbidden', `only the owner can change ${denied.join(', ')}`, { fields: denied });
  }
}

/**
 * `open` of {@link ownerOnlyFields} from `permissions.<role>` (task VM-917): a layer's explicit allow of `capability`
 * opens the fields, its deny answers 403 `permission_denied`, nothing explicit keeps them the owner's.
 */
export function permissionOpens(
  request: Parameters<typeof explicitPermission>[0],
  capability: string,
  targetProject?: string | null,
): () => boolean {
  return () => explicitPermission(request, capability, targetProject) === true;
}
