import type { SecretRefInput } from '@vibem/shared';
import { explicitPermission } from '../auth/permissions.js';
import { HttpError } from '../errors.js';
import { secretInputName } from '../secrets/index.js';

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

/**
 * 403 when a non-owner fills a credential field with the name of a stored secret or an external ref instead of a pasted
 * `{"value"}` (VM-2349). Adding an integration (`integrations.create`) may bring its own credential; the vault's
 * secrets stay the owner's whatever permissions open, so there is no `open` here. `inputs` by field path.
 */
export function pastedSecretsOnly(inputs: Record<string, SecretRefInput | null | undefined>): void {
  const denied = Object.entries(inputs)
    .filter(([, input]) => input != null && secretInputName(input) !== undefined)
    .map(([field]) => field);
  if (denied.length > 0) {
    throw new HttpError(
      403,
      'forbidden',
      `only the owner can use a stored secret for ${denied.join(', ')}: give the credential itself as {"value": "…"}`,
      { fields: denied },
    );
  }
}
