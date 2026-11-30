/**
 * Config layers that name an entity follow its rename (tasks VM-46, VM-104): `swap` returns the changed layer or null
 * when it does not name the entity; the global config and every project's overrides are rewritten in place.
 */
import type { JsonObject } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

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
