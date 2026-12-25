// Zod-free (task 227): used by the CLI through `@vibem/shared/light`.
/** Records whose keys may hold dots themselves: nixpkgs attributes (`python312Packages.requests`) and node names. */
const DOTTED_KEY_RECORDS = ['tools.pins', 'tools.exclude'] as const;

/**
 * The object keys of a dotted config path. In a record of free keys the rest of the path is one key (VM-2661):
 * `tools.pins.python312Packages.requests` → `['tools', 'pins', 'python312Packages.requests']`.
 */
export function configPathKeys(path: string): string[] {
  const free = configFreeKey(path);
  return free === null ? path.split('.') : [...path.slice(0, -free.length - 1).split('.'), free];
}

/** The key a path names in a record of free keys (a package, a node name), shown as it is written; else null. */
export function configFreeKey(path: string): string | null {
  const record = DOTTED_KEY_RECORDS.find((r) => path.startsWith(`${r}.`));
  return record ? path.slice(record.length + 1) : null;
}

/** Builds a one-path override document, e.g. `('modes.dev.max_run_minutes', 90)` → `{modes: {dev: {max_run_minutes: 90}}}`. */
export function overrideAtPath(path: string, value: unknown): Record<string, unknown> {
  const keys = configPathKeys(path);
  let doc: unknown = value;
  for (let i = keys.length - 1; i >= 0; i--) doc = { [keys[i] as string]: doc };
  return doc as Record<string, unknown>;
}

/**
 * Patch value that stores an explicit `null` in a layer (task 463): RFC 7396 `null` removes the key (the lower layer
 * applies again), so keys whose `null` means "off" while the default is not null (`schedule.quiet_hours`,
 * `notifications.digest`, auto-resolve minutes, …) are turned off with `{"$null": true}`.
 */
export const EXPLICIT_NULL: { readonly $null: true } = Object.freeze({ $null: true as const });

/** True for the `{"$null": true}` marker of {@link EXPLICIT_NULL}. */
export function isExplicitNull(v: unknown): boolean {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    (v as Record<string, unknown>).$null === true &&
    Object.keys(v).length === 1
  );
}

/**
 * A stored value (a layer, or a part of one) as the merge patch that writes it as it is (VM-2246): its nulls mean "off"
 * or "no limit", so they become {@link EXPLICIT_NULL}; a plain null in a patch would remove the key. Arrays replace as a
 * whole and stay as they are. Only for values to store, not for keys a patch removes.
 */
export function storedAsPatch(value: unknown): unknown {
  if (value === null) return { ...EXPLICIT_NULL };
  if (typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, storedAsPatch(v)]));
}
