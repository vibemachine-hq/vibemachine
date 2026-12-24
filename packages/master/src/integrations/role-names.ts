import { INTEGRATION_ROLE_NAMES, type JsonObject } from '@vibem/shared';

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A config layer whose `integrations.roles.*` name the integration `from` (any case), with `to` instead; null when none
 * does. A rename rewrites every layer with it (VM-2454): the former name resolves only until another integration takes it.
 */
export function swapRoleNames(from: string, to: string): (layer: JsonObject) => JsonObject | null {
  const key = from.toLowerCase();
  const is = (v: unknown) => typeof v === 'string' && v.toLowerCase() === key;
  return (layer) => {
    const all = layer.integrations;
    if (!isObj(all) || !isObj(all.roles)) return null;
    const roles: JsonObject = { ...all.roles };
    let changed = false;
    for (const role of INTEGRATION_ROLE_NAMES) {
      const v = roles[role];
      if (Array.isArray(v) ? !v.some(is) : !is(v)) continue;
      roles[role] = Array.isArray(v) ? [...new Set(v.map((n) => (is(n) ? to : n)))] : to;
      changed = true;
    }
    return changed ? { ...layer, integrations: { ...all, roles } } : null;
  };
}
