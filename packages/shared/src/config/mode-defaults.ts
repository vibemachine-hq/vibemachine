/**
 * Settings v2 foundation (VM-1664, proposal VM-1597 §3.10, design `docs/design/settings-v2.md`): the per-mode copies of
 * the config (`run_as.<mode>`, `network.<mode>`, `guards.run.<mode>`, …) take a `default` beside the modes. A layer's
 * `default` stands for every mode of the group that layer does not name itself, so a layer writes one value plus its
 * exceptions instead of five copies. Every layer is read with its `default` expanded ({@link expandModeDefaults}), so
 * the effective config — what every reader sees — keeps the flat per-mode form. Zod-free: the CLI's key check
 * (`shape.ts`) uses the groups too.
 */

/** The key of a group's default value. */
export const MODE_DEFAULT_KEY = 'default';

/** The work modes (research and design are task types of dev runs since VM-1840). */
const SCHEDULED = ['dev', 'test', 'merge'] as const;

/**
 * The groups with a `default` (VM-1664): the dotted path, the modes (or item kinds) it stands for and whether a mode's value is an
 * object merged over the default key by key (`network.default.allow` + `network.test.policy`) or a leaf that
 * replaces it. `keys` (object groups only, VM-1739) limits the keys the settings UI shows as one default row and a
 * stored layer is compacted for: the others stay per mode (`modes.<mode>.max_run_minutes` differs by design).
 */
export const MODE_DEFAULT_GROUPS: readonly {
  path: string;
  modes: readonly string[];
  object: boolean;
  keys?: readonly string[];
}[] = [
  { path: 'run_as', modes: SCHEDULED, object: false },
  { path: 'runtime', modes: SCHEDULED, object: false },
  { path: 'network', modes: SCHEDULED, object: true },
  { path: 'placement', modes: SCHEDULED, object: true },
  { path: 'guards.run', modes: SCHEDULED, object: true },
  // VM-1739: one "Finish and stop" limit for every mode, per mode only as an exception; run lengths stay per mode.
  { path: 'modes', modes: SCHEDULED, object: true, keys: ['finish_timeout_minutes'] },
  // Item kinds rather than modes (VM-1685); `assumption` is a single value of its own, not part of the group.
  { path: 'inbox.auto_resolve_minutes', modes: ['question', 'decision', 'proposal', 'blocked'], object: true },
];

/** The group at `path` (dotted), if any. */
export function modeDefaultGroup(path: string): (typeof MODE_DEFAULT_GROUPS)[number] | undefined {
  return MODE_DEFAULT_GROUPS.find((g) => g.path === path);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** `doc` with `value` at `path` (copies along the way). */
function withAt(doc: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [head, ...rest] = path as [string, ...string[]];
  if (rest.length === 0) return { ...doc, [head]: value };
  const sub = isPlainObject(doc[head]) ? doc[head] : {};
  return { ...doc, [head]: withAt(sub, rest, value) };
}

function at(doc: unknown, path: readonly string[]): unknown {
  let cur = doc;
  for (const seg of path) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * One layer with every group's `default` expanded into the modes the layer does not name (an object mode merges over
 * the default key by key); the `default` key goes. The input is not modified; without any `default` it is returned
 * as it is. A `default` that is not usable (null, or not an object where the group needs one) is left for the
 * validation to name.
 */
export function expandModeDefaults(doc: unknown): unknown {
  if (!isPlainObject(doc)) return doc;
  let out: Record<string, unknown> = doc;
  for (const g of MODE_DEFAULT_GROUPS) {
    const path = g.path.split('.');
    const group = at(out, path);
    if (!isPlainObject(group) || !(MODE_DEFAULT_KEY in group)) continue;
    const { [MODE_DEFAULT_KEY]: value, ...rest } = group;
    if (value === undefined) {
      out = withAt(out, path, rest);
      continue;
    }
    if (value === null || (g.object && !isPlainObject(value))) continue;
    const next: Record<string, unknown> = { ...rest };
    for (const mode of g.modes) {
      const own = rest[mode];
      if (own === undefined) next[mode] = structuredClone(value);
      else if (g.object && isPlainObject(own)) next[mode] = { ...structuredClone(value as object), ...own };
    }
    out = withAt(out, path, next);
  }
  return out;
}

const sameJson = (a: unknown, b: unknown): boolean => {
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameJson(a[k], b[k]));
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  return a === b;
};

/**
 * The differences-only form of one layer (VM-1664): a group whose layer names every mode with the same value becomes
 * `{default: value}`; partial or differing groups stay as they are. A group with `keys` (VM-1739) is compacted key by
 * key: a listed key every mode sets the same moves into `default`, the rest stays per mode. Reading the result
 * ({@link expandModeDefaults}) gives the same modes back. Returns the default paths written (`run_as.default`,
 * `modes.default.finish_timeout_minutes`).
 */
export function compactModeCopies(doc: unknown): { doc: unknown; compacted: string[] } {
  if (!isPlainObject(doc)) return { doc, compacted: [] };
  let out: Record<string, unknown> = doc;
  const compacted: string[] = [];
  for (const g of MODE_DEFAULT_GROUPS) {
    const path = g.path.split('.');
    const group = at(out, path);
    if (!isPlainObject(group) || MODE_DEFAULT_KEY in group) continue;
    if (g.keys) {
      const next: Record<string, unknown> = { ...group };
      const def: Record<string, unknown> = {};
      for (const key of g.keys) {
        const values = g.modes.map((m) =>
          isPlainObject(group[m]) ? (group[m] as Record<string, unknown>)[key] : undefined,
        );
        const first = values[0];
        if (first === undefined || first === null || !values.every((v) => sameJson(v, first))) continue;
        def[key] = structuredClone(first);
        for (const m of g.modes) {
          const { [key]: _, ...rest } = next[m] as Record<string, unknown>;
          if (Object.keys(rest).length > 0) next[m] = rest;
          else delete next[m];
        }
        compacted.push(`${g.path}.${MODE_DEFAULT_KEY}.${key}`);
      }
      if (Object.keys(def).length > 0) out = withAt(out, path, { ...next, [MODE_DEFAULT_KEY]: def });
      continue;
    }
    const first = group[g.modes[0]!];
    if (first === undefined || first === null) continue;
    if (!g.modes.every((m) => m in group && sameJson(group[m], first))) continue;
    const rest = Object.fromEntries(Object.entries(group).filter(([k]) => !g.modes.includes(k)));
    out = withAt(out, path, { ...rest, [MODE_DEFAULT_KEY]: structuredClone(first) });
    compacted.push(`${g.path}.${MODE_DEFAULT_KEY}`);
  }
  return { doc: compacted.length ? out : doc, compacted };
}
