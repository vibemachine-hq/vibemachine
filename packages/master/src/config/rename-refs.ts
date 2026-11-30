/**
 * Config layers that name an entity follow its rename (tasks VM-46, VM-104): `swap` returns the changed layer or null
 * when it does not name the entity; the global config and every project's overrides are rewritten in place.
 */
import type { JsonObject } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { secretSettingPaths } from '../secrets/inline.js';

export function renameInConfig(
  repos: Pick<Repositories, 'config' | 'projects'>,
  swap: (layer: JsonObject) => JsonObject | null,
): string[] {
  const changed: string[] = [];
  const global = repos.config.get()?.data as JsonObject | undefined;
  const next = global ? swap(global) : null;
  if (next) {
    repos.config.put(next);
    changed.push('global');
  }
  for (const project of repos.projects.list()) {
    const layer = project.config_overrides as JsonObject | null | undefined;
    const updated = layer ? swap(layer) : null;
    if (!updated) continue;
    repos.projects.update(project.id, { config_overrides: updated });
    changed.push(project.slug);
  }
  return changed;
}

/** A swap for `<key>.<mode>: string[]` lists (`mcp`, `skills`): `from` → `to` in every mode's list. */
export function swapInModeLists(key: string, from: string, to: string) {
  return (layer: JsonObject): JsonObject | null => {
    const lists = layer[key];
    if (!lists || typeof lists !== 'object' || Array.isArray(lists)) return null;
    let changed = false;
    const next: JsonObject = {};
    for (const [mode, list] of Object.entries(lists)) {
      if (Array.isArray(list) && list.includes(from)) {
        next[mode] = list.map((n) => (n === from ? to : n));
        changed = true;
      } else next[mode] = list as JsonObject[string];
    }
    return changed ? { ...layer, [key]: next } : null;
  };
}

/**
 * A swap for secret-name settings (task VM-105): every `SECRET_SETTING_PATHS` value equal to `from` becomes `to`
 * (Telegram/ntfy tokens, gate hook HMAC secrets). Only the affected maps are copied.
 */
export function swapSecretSettings(from: string, to: string) {
  return (layer: JsonObject): JsonObject | null => {
    let next: JsonObject | null = null;
    for (const path of secretSettingPaths(layer)) {
      const keys = path.split('.');
      let node: unknown = next ?? layer;
      for (const key of keys) node = (node as JsonObject)[key];
      if (node !== from) continue;
      next = setIn(next ?? layer, keys, to);
    }
    return next;
  };
}

/** `doc` with `value` at `keys` (copies along the path; the original is untouched). */
function setIn(doc: JsonObject, keys: readonly string[], value: string): JsonObject {
  const [head, ...rest] = keys as [string, ...string[]];
  return { ...doc, [head]: rest.length ? setIn(doc[head] as JsonObject, rest, value) : value };
}
