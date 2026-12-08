/**
 * Config settings that name other entities (tasks VM-120, VM-124): a reference is a config path pattern (`*` = any key
 * at that level, the shared registry `CONFIG_REFS`) holding a name or a list of names of some entity kind, with the
 * names that exist now. A config patch that adds an unknown name is refused (400 `validation_failed`,
 * `details.reason: unknown_reference`) or, for `warn` references, saved with a warning; `danglingRefs` lists unknown
 * names of every layer (`GET /config/check`); an entity's deletion removes its name from every layer
 * (`removeFromLayers`); a startup sweep drops names nothing answers to any more (`dropUnknown`).
 */
import { refNamesAt, refPathsIn, type ConfigRefKind, type JsonObject } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { renameInConfig } from './rename-refs.js';

export interface ConfigRef {
  /** Dotted config path pattern, e.g. `limits.account_order`, `mcp.*`. */
  path: string;
  /** What the names are, for messages: `account`. */
  kind: ConfigRefKind | string;
  /** A patch adding an unknown name: refused (default) or saved with a warning. */
  onUnknown?: 'reject' | 'warn';
  /** The names that exist now (for a project layer: `projectId`; project-scoped entities count there). */
  known(projectId?: string): ReadonlySet<string>;
}

export interface UnknownRef {
  ref: ConfigRef;
  /** The concrete path (`mcp.dev`). */
  path: string;
  names: string[];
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

/** `layer` with `value` at the dotted path (copies along it; the original is untouched; undefined drops the key). */
function withValue(layer: JsonObject, path: string, value: unknown): JsonObject {
  const [head, ...rest] = path.split('.') as [string, ...string[]];
  const child = layer[head];
  const next = rest.length
    ? withValue(
        child && typeof child === 'object' && !Array.isArray(child) ? (child as JsonObject) : {},
        rest.join('.'),
        value,
      )
    : value;
  const out: JsonObject = { ...layer, [head]: next as JsonObject[string] };
  if (next === undefined) delete out[head];
  return out;
}

/** Unknown names per concrete reference path in a layer. */
export function unknownRefs(
  layer: JsonObject | null | undefined,
  refs: readonly ConfigRef[],
  projectId?: string,
): UnknownRef[] {
  const out: UnknownRef[] = [];
  for (const ref of refs) {
    const paths = refPathsIn(layer, ref.path);
    if (paths.length === 0) continue;
    const known = ref.known(projectId);
    for (const path of paths) {
      const unknown = [...new Set(refNamesAt(layer, path).filter((n) => !known.has(n)))];
      if (unknown.length) out.push({ ref, path, names: unknown });
    }
  }
  return out;
}

/** Whether a changed config path touches a concrete reference path (equal, inside it, or one of its parents). */
const touches = (changed: string, path: string) =>
  changed === path || changed.startsWith(`${path}.`) || path.startsWith(`${changed}.`);

/**
 * Checks a patched layer (`next`, stored before as `before`) for unknown names it **adds** at a reference the patch
 * changed (`paths`: the changed config paths). Unknown names the layer already held are let through: an edit that
 * removes one of several stale names, or reorders around them, still saves (the Settings remove action, the start
 * sweep). A `reject` reference throws 400; `warn` references come back as warnings.
 */
export function checkRefs(
  before: JsonObject | null | undefined,
  next: JsonObject,
  paths: readonly string[],
  refs: readonly ConfigRef[],
  projectId?: string,
): string[] {
  const added = unknownRefs(next, refs, projectId)
    .filter((u) => paths.some((p) => touches(p, u.path)))
    .map((u) => {
      const had = new Set(refNamesAt(before, u.path));
      return { ...u, names: u.names.filter((n) => !had.has(n)) };
    })
    .filter((u) => u.names.length > 0);
  const text = (u: UnknownRef) =>
    `${u.path}: unknown ${u.ref.kind}${u.names.length > 1 ? 's' : ''} ${u.names.join(', ')}`;
  const rejected = added.filter((u) => (u.ref.onUnknown ?? 'reject') === 'reject');
  if (rejected.length) {
    throw new HttpError(400, 'validation_failed', rejected.map(text).join('; '), {
      reason: 'unknown_reference',
      unknown: Object.fromEntries(rejected.map((u) => [u.path, u.names])),
    });
  }
  return added.map((u) => `${text(u)} (saved; it works once that ${u.ref.kind} exists)`);
}

export interface DanglingRef {
  /** `global` or the project's slug. */
  layer: string;
  project_id: string | null;
  path: string;
  kind: string;
  names: string[];
}

/** Unknown names at every reference of every layer (`GET /config/check`, `vibem config check`). */
export function danglingRefs(
  repos: Pick<Repositories, 'config' | 'projects'>,
  refs: readonly ConfigRef[],
): DanglingRef[] {
  const out: DanglingRef[] = [];
  const global = repos.config.get()?.data as JsonObject | undefined;
  for (const u of unknownRefs(global, refs)) {
    out.push({ layer: 'global', project_id: null, path: u.path, kind: u.ref.kind, names: u.names });
  }
  for (const p of repos.projects.list()) {
    for (const u of unknownRefs(p.config_overrides as JsonObject, refs, p.id)) {
      out.push({ layer: p.slug, project_id: p.id, path: u.path, kind: u.ref.kind, names: u.names });
    }
  }
  return out;
}

/**
 * Removes `name` from every list (or clears every string) at the references matching `pattern` in the global config
 * and every project's overrides. Returns the layers changed (`global`, project slugs) and those where it emptied a
 * list or cleared a setting.
 */
export function removeFromLayers(
  repos: Pick<Repositories, 'config' | 'projects'>,
  pattern: string,
  name: string,
): { changed: string[]; emptied: string[] } {
  // One flag per layer the swap changed: renameInConfig lists changed layers in the order it visits them.
  const emptiedFlags: boolean[] = [];
  const changed = renameInConfig(repos, (layer) => {
    let next: JsonObject | null = null;
    let emptied = false;
    for (const path of refPathsIn(layer, pattern)) {
      const v = valueAt(next ?? layer, path);
      if (Array.isArray(v) && v.includes(name)) {
        const list = v.filter((n) => n !== name);
        emptied ||= list.length === 0;
        next = withValue(next ?? layer, path, list);
      } else if (v === name) {
        emptied = true;
        next = withValue(next ?? layer, path, undefined);
      }
    }
    if (next) emptiedFlags.push(emptied);
    return next;
  });
  return { changed, emptied: changed.filter((_, i) => emptiedFlags[i]) };
}

/**
 * Renames `from` → `to` in every list (or string) at the references matching `pattern` in the global config and every
 * project's overrides (an entity renamed, VM-1352: a notify integration). Returns the layers changed.
 */
export function renameInLayers(
  repos: Pick<Repositories, 'config' | 'projects'>,
  pattern: string,
  from: string,
  to: string,
): string[] {
  return renameInConfig(repos, (layer) => {
    let next: JsonObject | null = null;
    for (const path of refPathsIn(layer, pattern)) {
      const v = valueAt(next ?? layer, path);
      if (Array.isArray(v) && v.includes(from)) {
        next = withValue(next ?? layer, path, [...new Set(v.map((n) => (n === from ? to : n)))]);
      } else if (v === from) {
        next = withValue(next ?? layer, path, to);
      }
    }
    return next;
  });
}

/**
 * The startup sweep: drops unknown names at every given reference of every layer. Only for entities that exist
 * installation-wide (accounts): `known()` is asked without a project. Returns what it removed per layer (`global` or a
 * project slug) and concrete path.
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
    for (const { path, names } of bad) {
      const v = valueAt(next, path);
      next = withValue(next, path, Array.isArray(v) ? v.filter((n) => !names.includes(n as string)) : undefined);
    }
    perLayer.push(Object.fromEntries(bad.map(({ path, names }) => [path, names])));
    return next;
  });
  return Object.fromEntries(changed.map((layer, i) => [layer, perLayer[i]!]));
}
