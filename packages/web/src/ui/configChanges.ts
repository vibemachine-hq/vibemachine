/**
 * Recent changes of a config layer (VM-1751): the per-key changes between consecutive versions of the global config
 * (`/history?entity=config&id=global`) or of a project (`entity=project`, its `config_overrides`), newest first, and
 * the merge patch that sets one key back. A revert is an ordinary config PATCH, so owner-only keys and danger switches
 * keep the rights of a normal edit (the master refuses what the caller may not change).
 */
import { SECURITY_CONFIG_PATHS, type HistoryEntry } from '@vibem/shared';
import { buildPatch } from './config.js';

export interface ConfigChange {
  /** Dotted config path of the changed value. */
  path: string;
  /** The layer's value before (undefined = not set in this layer: inherited). */
  before: unknown;
  /** The layer's value after (undefined = removed from this layer). */
  after: unknown;
  actor: string;
  reason?: string | null;
  at: string;
  /** The version the change made. */
  version: number;
}

export type ConfigChangeScope = { kind: 'global' } | { kind: 'project'; id: string };

/** The history entity and id of a scope (the same query key as History & undo shares the cache). */
export function historyRef(scope: ConfigChangeScope): { entity: 'config' | 'project'; id: string } {
  return scope.kind === 'global' ? { entity: 'config', id: 'global' } : { entity: 'project', id: scope.id };
}

/** The layer's config document in a version: the global config's data, a project's `config_overrides`. */
export function layerOf(entry: HistoryEntry): unknown {
  const data = entry.data as Record<string, unknown>;
  return entry.entity === 'config' ? data.data : data.config_overrides;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Leaf values by dotted path: objects are walked, arrays and scalars are leaves. */
export function leafValues(value: unknown, prefix = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (!isRecord(value)) {
    if (prefix) out.set(prefix, value);
    return out;
  }
  for (const [k, v] of Object.entries(value)) leafValues(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}

/**
 * Per-key changes, newest first, from history entries in newest-first order. Only consecutive versions are compared:
 * the oldest listed version (or a create) has nothing to compare with and gives no changes.
 */
export function configChanges(entries: readonly HistoryEntry[], limit = 50): ConfigChange[] {
  const out: ConfigChange[] = [];
  for (let i = 0; i < entries.length - 1 && out.length < limit; i++) {
    const entry = entries[i]!;
    const previous = entries[i + 1]!;
    if (entry.op === 'delete') continue;
    const a = leafValues(layerOf(previous));
    const b = leafValues(layerOf(entry));
    const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
    for (const path of paths) {
      const before = a.get(path);
      const after = b.get(path);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      out.push({ path, before, after, actor: entry.actor, reason: entry.reason, at: entry.at, version: entry.version });
    }
  }
  return out.slice(0, limit);
}

/** The newest change of a key or of a value under it (a row for `limits.accounts` shows a change of `….dev`). */
export function changeOf(changes: readonly ConfigChange[], path: string): ConfigChange | undefined {
  return changes.find((c) => c.path === path || c.path.startsWith(`${path}.`));
}

/** Whether a change is still the key's current state: only the newest change of a key can be set back. */
export function isLatest(changes: readonly ConfigChange[], change: ConfigChange): boolean {
  return changes.find((c) => c.path === change.path) === change;
}

/** Who made a change, in words: owner, Controller, project controller, run <id tail>, automation, migration, … (VM-1599) */
export function changedBy(actor: string): string {
  if (actor === 'controller:global') return 'Controller';
  if (actor.startsWith('controller:')) return 'project controller';
  if (actor.startsWith('run:')) return `run ${actor.slice(4).slice(-6)}`;
  if (actor.startsWith('automation:')) return 'automation';
  if (actor === 'system:config-migration') return 'migration';
  return actor;
}

/** The merge patch that sets a change's key back to its value before (removed from the layer when it was unset). */
export function revertPatch(change: ConfigChange): Record<string, unknown> {
  return buildPatch(
    new Map([[change.path, change.before === undefined ? { kind: 'reset' } : { kind: 'set', value: change.before }]]),
  );
}

/** Owner-only keys (the security paths): a controller's revert of one is refused like its edit (VM-1751). */
export function isOwnerOnly(path: string): boolean {
  return SECURITY_CONFIG_PATHS.some((p) => path === p || path.startsWith(`${p}.`));
}

/**
 * Sets one change back through the layer's ordinary config PATCH with If-Match (never `/history/revert`, which would
 * restore the whole layer): the master applies the rights of an edit, so its refusal of an owner-only key or a stale
 * version reaches the caller.
 */
export function revertChange(
  change: ConfigChange,
  version: number | undefined,
  patch: (body: Record<string, unknown>, version: number) => Promise<unknown>,
): Promise<unknown> {
  if (version === undefined) return Promise.reject(new Error('the settings are still loading'));
  return patch(revertPatch(change), version);
}
