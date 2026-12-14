/**
 * One network policy and one allow list (VM-1738, settings v2): a stored layer's `network` group is rewritten as
 * `network.default` plus only the modes that differ, key by key — `{dev: {policy: full, allow: [a]}, test: {policy:
 * full, allow: [b]}, merge: {policy: full}}` becomes `{default: {policy: full, allow: [a, b]}}` when the lists do
 * nothing (the runs of those modes get `full` or `none` everywhere the layer reaches). Lists that decide a run's
 * egress are never merged, so every run keeps its network. Only the startup config sweep calls it: whether a list
 * decides anything depends on the other layers.
 */
import type { ConfigLayerChange } from './merge.js';
import { expandModeDefaults, MODE_DEFAULT_KEY, modeDefaultGroup } from './mode-defaults.js';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (!isObj(v)) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, sorted(v[k])]),
  );
}

export interface NetworkFoldOptions {
  /**
   * Whether the allow list this layer sets for `mode` does nothing: every run it reaches gets policy `full` (without
   * the prompt builder's "no network") or `none` (`allowListActive` false).
   */
  inactive: (mode: string) => boolean;
}

/**
 * The layer with its `network` group folded (see the file comment) and one change per folded part. Returns the layer
 * unchanged (the same object) when there is nothing to fold or the group is not usable.
 */
export function foldNetworkLayer(
  doc: unknown,
  opts: NetworkFoldOptions,
): { doc: unknown; changes: ConfigLayerChange[] } {
  const none = { doc, changes: [] as ConfigLayerChange[] };
  if (!isObj(doc) || !isObj(doc.network)) return none;
  const original = doc.network;
  const modes = modeDefaultGroup('network')!.modes;
  if (Object.keys(original).some((k) => k !== MODE_DEFAULT_KEY && !modes.includes(k))) return none;
  const expanded = (expandModeDefaults({ network: original }) as Obj).network;
  if (!isObj(expanded) || MODE_DEFAULT_KEY in expanded) return none;
  const flat: Record<string, Obj> = {};
  for (const m of modes) {
    const v = expanded[m];
    if (v === undefined) continue;
    if (!isObj(v)) return none;
    flat[m] = { ...v };
  }
  const changes: ConfigLayerChange[] = [];

  // 1. Lists that do nothing become one list: the union of them, in their order, for every mode whose list does
  //    nothing. Only when no mode would take it as its working list (each mode either does nothing with a list or
  //    sets its own).
  const listed = modes.filter((m) => Array.isArray(flat[m]?.allow));
  const idle = listed.filter((m) => opts.inactive(m));
  const fits = modes.every((m) => opts.inactive(m) || Array.isArray(flat[m]?.allow));
  if (idle.length > 0 && fits) {
    const union = [...new Set(idle.flatMap((m) => flat[m]!.allow as string[]))];
    const changed = modes.filter((m) => opts.inactive(m) && !same(flat[m]?.allow, union));
    if (changed.length > 0) {
      for (const m of modes) if (opts.inactive(m)) flat[m] = { ...(flat[m] ?? {}), allow: [...union] };
      changes.push({
        key: 'network.allow',
        value: Object.fromEntries(idle.map((m) => [m, (expanded[m] as Obj).allow])),
        use: 'network.default.allow',
        note:
          `${idle.map((m) => `\`network.${m}.allow\``).join(', ')} did nothing (policy full or none) → one list ` +
          `\`network.default.allow\` (${union.length} host${union.length === 1 ? '' : 's'}); it takes effect for ` +
          'the modes whose policy becomes allowlist (VM-1738)',
      });
    }
  }

  // 2. A key every mode names moves to `network.default` with the value most modes have (the first mode wins a tie);
  //    the modes keep it only where they differ. A key some mode does not name stays where it is (a default would
  //    replace what that mode inherits from a lower layer).
  const keys = [...new Set(modes.flatMap((m) => Object.keys(flat[m] ?? {})))];
  const def: Obj = {};
  for (const k of keys) {
    if (!modes.every((m) => flat[m] !== undefined && k in flat[m]!)) continue;
    const count = (v: unknown) => modes.filter((m) => same(flat[m]![k], v)).length;
    const top = modes.map((m) => flat[m]![k]).reduce((best, v) => (count(v) > count(best) ? v : best));
    if (count(top) < 2) continue;
    def[k] = top;
    for (const m of modes) if (same(flat[m]![k], top)) delete flat[m]![k];
  }
  const next: Obj = {};
  if (Object.keys(def).length > 0) next[MODE_DEFAULT_KEY] = def;
  for (const m of modes) if (flat[m] && Object.keys(flat[m]!).length > 0) next[m] = flat[m];
  if (same(next, original)) return none;

  // One note per key whose layout changed (the allow lists of step 1 have theirs).
  const layout = (group: Obj, k: string) =>
    [MODE_DEFAULT_KEY, ...modes].map((m) => (isObj(group[m]) ? (group[m] as Obj)[k] : undefined));
  const shown = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
  const allKeys = [
    ...new Set([...keys, ...Object.keys(isObj(original[MODE_DEFAULT_KEY]) ? original[MODE_DEFAULT_KEY] : {})]),
  ];
  for (const k of allKeys) {
    if (same(layout(next, k), layout(original, k))) continue;
    if (k === 'allow' && changes.some((c) => c.key === 'network.allow')) continue;
    const exceptions = modes.filter((m) => isObj(next[m]) && k in (next[m] as Obj));
    changes.push({
      key: `network.${k}`,
      value: Object.fromEntries(modes.map((m) => [m, (expanded[m] as Obj | undefined)?.[k]])),
      use: k in def ? `network.default.${k}` : `network.<mode>.${k}`,
      note:
        k in def
          ? `\`network.<mode>.${k}\` → \`network.default.${k}\` ${shown(def[k])}` +
            (exceptions.length
              ? ` with ${exceptions.map((m) => `\`network.${m}.${k}\``).join(', ')} as exception${exceptions.length === 1 ? '' : 's'}`
              : ' for every mode') +
            ' (one value; only modes that differ are listed, VM-1738)'
          : `\`network.${k}\` is set per mode (VM-1738)`,
    });
  }
  if (changes.length === 0) {
    changes.push({
      key: 'network',
      value: original,
      use: 'network.default',
      note: '`network` keeps only the modes that differ from `network.default` (VM-1738)',
    });
  }
  return { doc: { ...doc, network: next }, changes };
}
