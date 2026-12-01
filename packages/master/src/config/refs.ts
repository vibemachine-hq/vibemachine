/**
 * Config settings that name other entities (task VM-120; VM-124 adds more): a reference is a config path holding a
 * name or a list of names of some entity kind, with the names that exist now. A config patch that writes an unknown
 * name there is refused (400 `validation_failed`, `details.reason: unknown_reference`); an entity's deletion removes its name from every layer
 * (`removeFromLayers`); a startup sweep drops names nothing answers to any more (`dropUnknown`).
 */
import type { JsonObject } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { renameInConfig } from './rename-refs.js';

export interface ConfigRef {
  /** Dotted config path, e.g. `limits.account_order`. */
  path: string;
  /** What the names are, for messages: `account`. */
  kind: string;
  /** The names that exist now. */
  known(): ReadonlySet<string>;
}

/** The value at a dotted path of a layer (undefined when absent). */
function valueAt(layer: JsonObject | null | undefined, path: string): unknown {
  let node: unknown = layer;
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = (node as JsonObject)[key];
  }
  return node;
}

/** `layer` with `value` at the dotted path (copies along it; the original is untouched). */
function withValue(layer: JsonObject, path: string, value: unknown): JsonObject {
  const [head, ...rest] = path.split('.') as [string, ...string[]];
  const child = layer[head];
  return {
    ...layer,
    [head]: (rest.length
      ? withValue(
          child && typeof child === 'object' && !Array.isArray(child) ? (child as JsonObject) : {},
          rest.join('.'),
          value,
        )
      : value) as JsonObject[string],
  };
}

const namesAt = (layer: JsonObject | null | undefined, path: string): string[] => {
  const v = valueAt(layer, path);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : [];
};

/** Unknown names per reference in a layer. */
export function unknownRefs(
  layer: JsonObject | null | undefined,
  refs: readonly ConfigRef[],
): { ref: ConfigRef; names: string[] }[] {
  const out: { ref: ConfigRef; names: string[] }[] = [];
  for (const ref of refs) {
    const names = namesAt(layer, ref.path);
    if (names.length === 0) continue;
    const known = ref.known();
    const unknown = [...new Set(names.filter((n) => !known.has(n)))];
    if (unknown.length) out.push({ ref, names: unknown });
  }
  return out;
}

/**
 * Refuses a patched layer (`next`, stored before as `before`) that adds unknown names at a reference the patch changed
 * (`paths`: the changed config paths). Unknown names the layer already held are let through: an edit that removes one
 * of several stale names, or reorders around them, still saves (the Settings remove action, the startup sweep).
 */
export function checkRefs(
  before: JsonObject | null | undefined,
  next: JsonObject,
  paths: readonly string[],
  refs: readonly ConfigRef[],
): void {
  const touched = refs.filter((r) =>
    paths.some((p) => p === r.path || p.startsWith(`${r.path}.`) || r.path.startsWith(`${p}.`)),
  );
  const bad = unknownRefs(next, touched)
    .map(({ ref, names }) => {
      const had = new Set(namesAt(before, ref.path));
      return { ref, names: names.filter((n) => !had.has(n)) };
    })
    .filter(({ names }) => names.length > 0);
  if (bad.length === 0) return;
  const what = bad.map(
    ({ ref, names }) => `${ref.path}: unknown ${ref.kind}${names.length > 1 ? 's' : ''} ${names.join(', ')}`,
  );
  throw new HttpError(400, 'validation_failed', `${what.join('; ')}`, {
    reason: 'unknown_reference',
    unknown: Object.fromEntries(bad.map(({ ref, names }) => [ref.path, names])),
  });
}

/**
 * Removes `name` from the list at `path` in the global config and every project's overrides. Returns the layers changed
 * (`global`, project slugs) and those whose list it emptied.
 */
export function removeFromLayers(
  repos: Pick<Repositories, 'config' | 'projects'>,
  path: string,
  name: string,
): { changed: string[]; emptied: string[] } {
  // One flag per layer the swap changed: renameInConfig lists changed layers in the order it visits them.
  const emptiedFlags: boolean[] = [];
  const changed = renameInConfig(repos, (layer) => {
    const v = valueAt(layer, path);
    if (!Array.isArray(v) || !v.includes(name)) return null;
    const next = v.filter((n) => n !== name);
    emptiedFlags.push(next.length === 0);
    return withValue(layer, path, next);
  });
  return { changed, emptied: changed.filter((_, i) => emptiedFlags[i]) };
}

/**
 * The startup sweep: drops unknown names at every reference of every layer. Returns what it removed per layer
 * (`global` or a project slug) and path.
 */
export function dropUnknown(
  repos: Pick<Repositories, 'config' | 'projects'>,
  refs: readonly ConfigRef[],
): Record<string, Record<string, string[]>> {
  const perLayer: Record<string, string[]>[] = [];
  const changed = renameInConfig(repos, (layer) => {
    const bad = unknownRefs(layer, refs);
    if (bad.length === 0) return null;
    let next = layer;
    for (const { ref, names } of bad) {
      const v = valueAt(next, ref.path);
      next = withValue(next, ref.path, Array.isArray(v) ? v.filter((n) => !names.includes(n as string)) : undefined);
    }
    perLayer.push(Object.fromEntries(bad.map(({ ref, names }) => [ref.path, names])));
    return next;
  });
  return Object.fromEntries(changed.map((layer, i) => [layer, perLayer[i]!]));
}
