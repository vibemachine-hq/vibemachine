import type { z } from 'zod';
import { isExplicitNull } from './path.js';
import { ConfigOverridesSchema, ConfigSchema, DEFAULT_CONFIG, type Config, type ConfigOverrides } from './schema.js';

/** Config layers in merge order (later wins). `default` is the built-in SPEC §5 defaults. */
export const CONFIG_LAYERS = ['default', 'global', 'project', 'mode', 'task'] as const;
export type ConfigLayer = (typeof CONFIG_LAYERS)[number];

/** Override documents per layer; missing layers are skipped. */
export type ConfigLayers = Partial<Record<Exclude<ConfigLayer, 'default'>, ConfigOverrides | null | undefined>>;

/** One validation problem with a dotted path into the config document (e.g. `modes.dev.effort`). */
export interface ConfigIssue {
  path: string;
  message: string;
}

export type ConfigValidation<T> = { ok: true; value: T } | { ok: false; errors: ConfigIssue[] };

/** Provenance of one leaf of the effective config (`vibem config get --effective --explain`). */
export interface ConfigExplainEntry {
  path: string;
  value: unknown;
  /** Layer the effective value comes from. */
  source: ConfigLayer;
  /** Earlier layers that set this path and were overridden, in merge order. */
  overridden: { source: ConfigLayer; value: unknown }[];
}

export interface EffectiveConfig {
  config: Config;
  /** Leaves in document order. Arrays and records with free keys (labels) are leaves: they are replaced whole. */
  explain: ConfigExplainEntry[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** Fixed-key objects of the config are merged key by key; everything else (arrays, label maps) is a leaf. */
const RECORD_PATHS = /^placement\.[^.]+\.(require|prefer)$/;
function isMergeable(path: string, v: unknown): v is Record<string, unknown> {
  return isPlainObject(v) && !RECORD_PATHS.test(path);
}

function toIssues(error: z.ZodError): ConfigIssue[] {
  return error.issues
    .map((i) => {
      const keys = i.code === 'unrecognized_keys' ? i.keys : [];
      const base = i.path.map(String).join('.');
      if (keys.length > 0) {
        return keys.map((k) => ({ path: base ? `${base}.${k}` : k, message: 'unknown key' }));
      }
      return [{ path: base || '(root)', message: i.message }];
    })
    .flat();
}

/** Pre-task-212 resource keys and where they live now. */
const LEGACY_RESOURCE_KEYS = { mem_limit_mb: 'memory_mb', cpus: 'cpus', pids: 'pids' } as const;

/**
 * Reads the legacy values of an override layer as their current form: the pre-task-212 keys
 * `resources.mem_limit_mb|cpus|pids` as `resources.limits.memory_mb|cpus|pids` (an explicit `resources.limits.*` in the
 * same layer wins), `updates.channel: main` as `prerelease` (VM-1360); retired settings (`registry.prebuild_node_images`,
 * VM-1581; `updates.auto_apply`, VM-1582) are dropped. Other input is returned as it is; the input is not modified.
 */
export function normalizeConfigLayer(doc: unknown): unknown {
  return normalizeResources(normalizeUpdateChannel(dropRetired(doc)));
}

/**
 * Retired settings stored layers may still hold: `registry.prebuild_node_images` went with the node image builds
 * (VM-1581), `updates.auto_apply` with the self-update pipeline (VM-1582).
 */
const RETIRED: readonly (readonly [string, string])[] = [
  ['registry', 'prebuild_node_images'],
  ['updates', 'auto_apply'],
];

function dropRetired(doc: unknown): unknown {
  if (!isPlainObject(doc)) return doc;
  let out = doc;
  for (const [section, key] of RETIRED) {
    const sub = out[section];
    if (!isPlainObject(sub) || !(key in sub)) continue;
    const { [key]: _retired, ...rest } = sub;
    out = { ...out, [section]: rest };
  }
  return out;
}

/** `updates.channel: main` is the old name of `prerelease` (task VM-1360): read and written as it. */
function normalizeUpdateChannel(doc: unknown): unknown {
  if (!isPlainObject(doc) || !isPlainObject(doc.updates) || doc.updates.channel !== 'main') return doc;
  return { ...doc, updates: { ...doc.updates, channel: 'prerelease' } };
}

function normalizeResources(doc: unknown): unknown {
  if (!isPlainObject(doc) || !isPlainObject(doc.resources)) return doc;
  const resources: Record<string, unknown> = { ...doc.resources };
  const legacy = Object.keys(LEGACY_RESOURCE_KEYS).filter((k) => k in resources);
  if (legacy.length === 0) return doc;
  const limits: Record<string, unknown> = isPlainObject(resources.limits) ? { ...resources.limits } : {};
  for (const k of legacy as (keyof typeof LEGACY_RESOURCE_KEYS)[]) {
    const target = LEGACY_RESOURCE_KEYS[k];
    if (!(target in limits)) limits[target] = resources[k];
    delete resources[k];
  }
  resources.limits = limits;
  return { ...doc, resources };
}

/** Validates one override layer (on write: global config, project overrides, mode or task overrides). */
export function validateConfigOverrides(doc: unknown): ConfigValidation<ConfigOverrides> {
  const r = ConfigOverridesSchema.safeParse(normalizeConfigLayer(doc));
  return r.success ? { ok: true, value: r.data } : { ok: false, errors: toIssues(r.error) };
}

/** Validates a complete config document. */
export function validateConfig(doc: unknown): ConfigValidation<Config> {
  const r = ConfigSchema.safeParse(doc);
  return r.success ? { ok: true, value: r.data } : { ok: false, errors: toIssues(r.error) };
}

/**
 * Deep merge: objects merge key by key, arrays and label maps are replaced, `null` replaces (e.g. `budget.daily_usd:
 * null` removes a budget), `undefined` keys are skipped. Inputs are not mutated.
 */
export function mergeConfig<T>(base: T, override: unknown, path = ''): T {
  if (override === undefined) return base;
  if (!isMergeable(path, base) || !isMergeable(path, override)) return structuredClone(override) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    out[k] = mergeConfig(out[k], v, path ? `${path}.${k}` : k);
  }
  return out as T;
}

/** Records, for every leaf path set by `doc`, the layer and value. */
function collectLeaves(
  doc: unknown,
  source: ConfigLayer,
  sink: Map<string, { source: ConfigLayer; value: unknown }[]>,
  path = '',
): void {
  if (doc === undefined) return;
  if (path !== '' && !isMergeable(path, doc)) {
    const list = sink.get(path) ?? [];
    list.push({ source, value: doc });
    sink.set(path, list);
    return;
  }
  if (!isPlainObject(doc)) return;
  for (const [k, v] of Object.entries(doc)) collectLeaves(v, source, sink, path ? `${path}.${k}` : k);
}

/**
 * Error thrown when a layer or the merged result is invalid. `layer` names the offending layer (`effective` when
 * the layers are individually valid but the merge result is not).
 */
export class ConfigValidationError extends Error {
  constructor(
    public readonly layer: ConfigLayer | 'effective',
    public readonly errors: ConfigIssue[],
  ) {
    super(`invalid config (${layer}): ${errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`);
    this.name = 'ConfigValidationError';
  }
}

/**
 * Computes the effective config: defaults → global → project → mode → task, with provenance for every leaf.
 * Each layer is validated first; throws `ConfigValidationError` with paths on invalid input.
 */
export function resolveConfig(layers: ConfigLayers = {}): EffectiveConfig {
  const sources = new Map<string, { source: ConfigLayer; value: unknown }[]>();
  collectLeaves(DEFAULT_CONFIG, 'default', sources);
  let merged: unknown = DEFAULT_CONFIG;
  for (const layer of CONFIG_LAYERS) {
    if (layer === 'default') continue;
    const doc = layers[layer];
    if (doc === undefined || doc === null) continue;
    const v = validateConfigOverrides(doc);
    if (!v.ok) throw new ConfigValidationError(layer, v.errors);
    collectLeaves(v.value, layer, sources);
    merged = mergeConfig(merged, v.value);
  }
  const final = validateConfig(merged);
  if (!final.ok) throw new ConfigValidationError('effective', final.errors);

  const explain: ConfigExplainEntry[] = [];
  const walk = (node: unknown, path: string): void => {
    if (path !== '' && !isMergeable(path, node)) {
      const hist = sources.get(path) ?? [];
      const last = hist[hist.length - 1];
      explain.push({
        path,
        value: node,
        source: last?.source ?? 'default',
        overridden: hist.slice(0, -1),
      });
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(final.value, '');
  return { config: final.value, explain };
}

/** Value at a dotted path (`modes.dev.model`) or `undefined`. */
export function getConfigPath(config: unknown, path: string): unknown {
  let cur: unknown = config;
  for (const key of path.split('.')) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * JSON Merge Patch (RFC 7396) for override documents: objects merge key by key, `null` removes a key,
 * `{"$null": true}` stores an explicit `null` (overrides lower layers), anything else (arrays, scalars) replaces.
 * Returns a new document; `target` is not modified.
 */
export function applyMergePatch(target: unknown, patch: unknown): unknown {
  if (isExplicitNull(patch)) return null;
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v === null) delete out[k];
    else out[k] = applyMergePatch(out[k], v);
  }
  return out;
}

/** Dotted paths of the leaves that differ between two override documents (added, removed or changed). */
export function changedConfigPaths(before: unknown, after: unknown, path = ''): string[] {
  if (isPlainObject(before) && isPlainObject(after) && !RECORD_PATHS.test(path)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((k) => changedConfigPaths(before[k], after[k], path ? `${path}.${k}` : k));
  }
  if (isPlainObject(before) && after === undefined && !RECORD_PATHS.test(path)) {
    return changedConfigPaths(before, {}, path);
  }
  if (before === undefined && isPlainObject(after) && !RECORD_PATHS.test(path)) {
    return changedConfigPaths({}, after, path);
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [path || '(root)'];
}

/** Removes objects left empty (e.g. after `null` removals), except label maps where `{}` is a meaningful override. */
export function pruneEmptyObjects(doc: unknown, path = ''): unknown {
  if (!isPlainObject(doc) || RECORD_PATHS.test(path)) return doc;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    const p = path ? `${path}.${k}` : k;
    const pruned = pruneEmptyObjects(v, p);
    if (isPlainObject(pruned) && Object.keys(pruned).length === 0 && !RECORD_PATHS.test(p)) continue;
    out[k] = pruned;
  }
  return out;
}

export { overrideAtPath, EXPLICIT_NULL, isExplicitNull } from './path.js';
